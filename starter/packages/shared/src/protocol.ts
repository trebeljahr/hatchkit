import { z } from "zod";
import type { RoomMember } from "./types";

// ── Limits ───────────────────────────────────────────────────────────

/** Largest frame the room socket accepts, in bytes. The server closes a
 *  socket that sends more (close code 1009) before parsing anything. */
export const MAX_ROOM_FRAME_BYTES = 16 * 1024;

/** Longest chat message, in characters. */
export const MAX_CHAT_TEXT_LENGTH = 2000;

/** Room ids are short names, never free text: they become Redis keys. */
export const ROOM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/;

/** Close code for "this account may not join that room". The client stops
 *  reconnecting: asking again gets the same answer. */
export const ROOM_FORBIDDEN_CLOSE_CODE = 4403;

// ── Client → Server ──────────────────────────────────────────────────

export const roomIdSchema = z.string().regex(ROOM_ID_PATTERN);

/** Every frame a client may send. The server parses each one with this
 *  schema and answers anything else with an `INVALID_MESSAGE` error.
 *  `strict` on purpose: an unknown key is a client the server does not
 *  understand, not something to pass on to the room. */
export const clientToServerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("join-room"), roomId: roomIdSchema }),
  z.strictObject({ type: z.literal("leave-room") }),
  z.strictObject({ type: z.literal("chat"), text: z.string().min(1).max(MAX_CHAT_TEXT_LENGTH) }),
  z.strictObject({ type: z.literal("action"), payload: z.record(z.string(), z.unknown()) }),
]);

export type ClientToServerMessage =
  | { type: "join-room"; roomId: string }
  | { type: "leave-room" }
  | { type: "chat"; text: string }
  | { type: "action"; payload: Record<string, unknown> };

// ── Server → Client ──────────────────────────────────────────────────

export type ServerToClientMessage =
  | { type: "room-state"; roomId: string; members: RoomMember[] }
  | { type: "member-joined"; member: RoomMember }
  | { type: "member-left"; userId: string }
  | { type: "chat"; userId: string; displayName: string; text: string }
  | { type: "state-update"; payload: Record<string, unknown> }
  | { type: "error"; code: string; message: string };
