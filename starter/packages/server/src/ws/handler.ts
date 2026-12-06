import { WebSocketServer, type WebSocket } from "ws";
import type { Server } from "http";
import {
  clientToServerMessageSchema,
  MAX_ROOM_FRAME_BYTES,
  ROOM_FORBIDDEN_CLOSE_CODE,
} from "@starter/shared";
// ── client-core ──────────────────────────────────────────────────
import { SYNC_PATH } from "@starter/shared";
// ── end client-core ──────────────────────────────────────────────
import { authenticateUpgrade } from "./auth.js";
import { canJoinRoom } from "./room-access.js";
import { RoomManager } from "./rooms.js";
import { env, getTrustedOrigins } from "../config/env.js";
import { isRedisReady } from "../db/redis.js";

const PING_INTERVAL_MS = 10_000;

export const roomManager = new RoomManager();

export function setupWebSocket(server: Server): WebSocketServer {
  // `ws` defaults to 100 MiB per frame. A room frame is a short JSON
  // message; a larger one closes the socket (1009) before it is buffered.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_ROOM_FRAME_BYTES });

  // Handle HTTP upgrade manually for path/origin validation
  server.on("upgrade", async (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const path = url.pathname;

    // ── client-core ──────────────────────────────────────────────────
    // The sync feed owns `/api/sync` and sets itself up on the same HTTP
    // server (sync/handler.ts). EVERY `upgrade` listener runs for EVERY
    // upgrade, and the first one to `socket.destroy()` wins — so this listener
    // has to yield a path that is not its own rather than reject it as unknown.
    //
    // It is not symmetric, and that is the whole bug: this check is synchronous
    // while the sync feed awaits authentication, so without this line every
    // `/api/sync` upgrade is destroyed before the feed ever sees it. The
    // symptom is a socket that connects and closes immediately with no close
    // code, and it points at neither feature.
    //
    // A `return` rather than deleting the `destroy()` below: a genuinely
    // unknown path should still be refused promptly instead of hanging until
    // the client times out.
    if (path === SYNC_PATH) return;
    // ── end client-core ──────────────────────────────────────────────

    // Only accept WS connections on known paths
    if (path !== "/ws" && path !== "/api/ws") {
      socket.destroy();
      return;
    }

    if (!isRedisReady()) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }

    // Origin validation in production
    if (env.isProduction) {
      const trusted = getTrustedOrigins();
      const origin = req.headers.origin;
      if (origin && trusted.length > 0 && !trusted.includes(origin)) {
        socket.destroy();
        return;
      }
    }

    // Authenticate
    let session: Awaited<ReturnType<typeof authenticateUpgrade>>;
    try {
      session = await authenticateUpgrade(req);
    } catch {
      socket.destroy();
      return;
    }
    if (!session?.user || socket.destroyed || !server.listening || !isRedisReady()) {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      (ws as WebSocket & { userId?: string; displayName?: string }).userId = session?.user?.id;
      (ws as WebSocket & { displayName?: string }).displayName = session?.user?.name ?? "Anonymous";
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket & { userId?: string; displayName?: string }, req) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const roomId = url.searchParams.get("roomId");

    // Serialise this socket's joins, messages and close: Redis joins are async,
    // so an action sent immediately after upgrade must wait for membership.
    let pending = Promise.resolve();
    const run = (work: () => Promise<void>): void => {
      pending = pending.then(work).catch((error: unknown) => {
        console.error("[ws] Room operation failed:", error);
        ws.close(1012, "Room temporarily unavailable");
      });
    };

    // Every join passes the access rule (room-access.ts) first. A refused
    // join from the upgrade URL closes the socket with a code the client
    // does not retry; a refused `join-room` frame leaves the socket in the
    // room it was in.
    const join = (requested: string, closeOnRefusal: boolean): void => {
      const userId = ws.userId;
      if (!userId) return;
      run(async () => {
        if (!(await canJoinRoom({ roomId: requested, userId }))) {
          roomManager.send(ws, {
            type: "error",
            code: "ROOM_FORBIDDEN",
            message: "You cannot join this room",
          });
          if (closeOnRefusal) ws.close(ROOM_FORBIDDEN_CLOSE_CODE, "Room access denied");
          return;
        }
        await roomManager.join(requested, userId, ws.displayName ?? "Anonymous", ws);
      });
    };

    // Auto-join room if roomId provided
    if (roomId !== null) join(roomId, true);

    // Ping/pong heartbeat
    let isAlive = true;
    ws.on("pong", () => {
      isAlive = true;
    });

    const pingInterval = setInterval(() => {
      if (!isAlive) {
        clearInterval(pingInterval);
        ws.terminate();
        return;
      }
      isAlive = false;
      ws.ping();
    }, PING_INTERVAL_MS);

    // Message handling
    ws.on("message", (data) => {
      // Nothing reaches the room manager, or another member, unless it is
      // one of the frames the protocol defines (shared/src/protocol.ts).
      let parsed: ReturnType<typeof clientToServerMessageSchema.safeParse>;
      try {
        parsed = clientToServerMessageSchema.safeParse(JSON.parse(data.toString()));
      } catch {
        parsed = clientToServerMessageSchema.safeParse(undefined);
      }
      if (!parsed.success) {
        roomManager.send(ws, {
          type: "error",
          code: "INVALID_MESSAGE",
          message: "Could not parse message",
        });
        return;
      }
      const message = parsed.data;
      if (message.type === "join-room") join(message.roomId, false);
      else run(() => roomManager.handleMessage(ws, message));
    });

    // Cleanup on close
    ws.on("close", () => {
      clearInterval(pingInterval);
      run(() => roomManager.leave(ws));
    });
  });

  return wss;
}
