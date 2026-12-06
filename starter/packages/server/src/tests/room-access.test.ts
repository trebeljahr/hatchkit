import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  clientToServerMessageSchema,
  MAX_CHAT_TEXT_LENGTH,
  MAX_ROOM_FRAME_BYTES,
  ROOM_FORBIDDEN_CLOSE_CODE,
} from "@starter/shared";
import {
  _resetRoomAccess,
  canJoinRoom,
  defaultRoomAccess,
  setRoomAccess,
} from "../ws/room-access.js";

afterEach(() => _resetRoomAccess());

test("by default an account joins its own room and public rooms, nothing else", async () => {
  assert.equal(await canJoinRoom({ roomId: "user:alice", userId: "alice" }), true);
  assert.equal(await canJoinRoom({ roomId: "public:lobby", userId: "alice" }), true);
  assert.equal(await canJoinRoom({ roomId: "user:bob", userId: "alice" }), false);
  assert.equal(await canJoinRoom({ roomId: "game:42", userId: "alice" }), false);
  assert.equal(await canJoinRoom({ roomId: "lobby", userId: "alice" }), false);
});

test("a malformed room id is refused before any rule runs", async () => {
  let asked = 0;
  setRoomAccess(() => {
    asked += 1;
    return true;
  });
  for (const roomId of ["", " ", "a b", "x".repeat(129), ":lead", "a\nb", "a*"]) {
    assert.equal(await canJoinRoom({ roomId, userId: "alice" }), false, JSON.stringify(roomId));
  }
  assert.equal(await canJoinRoom({ roomId: "game:42", userId: "" }), false);
  assert.equal(asked, 0);
});

test("the app's rule decides, and only a real true opens a room", async () => {
  setRoomAccess(async ({ roomId, userId }) => {
    if (defaultRoomAccess({ roomId, userId })) return true;
    return roomId === "game:42" && userId === "alice";
  });
  assert.equal(await canJoinRoom({ roomId: "game:42", userId: "alice" }), true);
  assert.equal(await canJoinRoom({ roomId: "game:42", userId: "bob" }), false);
  assert.equal(await canJoinRoom({ roomId: "user:bob", userId: "bob" }), true);

  setRoomAccess(() => "yes" as unknown as boolean);
  assert.equal(await canJoinRoom({ roomId: "game:42", userId: "alice" }), false);
});

test("a rule that throws refuses", async (t) => {
  t.mock.method(console, "error", () => {});
  setRoomAccess(() => {
    throw new Error("database unavailable");
  });
  assert.equal(await canJoinRoom({ roomId: "game:42", userId: "alice" }), false);
});

test("only the protocol's frames parse", () => {
  const ok = (frame: unknown) => clientToServerMessageSchema.safeParse(frame).success;
  assert.equal(ok({ type: "join-room", roomId: "public:lobby" }), true);
  assert.equal(ok({ type: "leave-room" }), true);
  assert.equal(ok({ type: "chat", text: "hello" }), true);
  assert.equal(ok({ type: "action", payload: { move: 1 } }), true);

  assert.equal(ok(undefined), false);
  assert.equal(ok("chat"), false);
  assert.equal(ok({ type: "state-update", payload: {} }), false, "a server frame is not a client frame");
  assert.equal(ok({ type: "join-room", roomId: 7 }), false);
  assert.equal(ok({ type: "join-room", roomId: "a b" }), false);
  assert.equal(ok({ type: "chat", text: "" }), false);
  assert.equal(ok({ type: "chat", text: "x".repeat(MAX_CHAT_TEXT_LENGTH + 1) }), false);
  assert.equal(ok({ type: "chat", text: { toString: "x" } }), false);
  assert.equal(ok({ type: "chat", text: "hi", userId: "bob" }), false, "no extra keys");
  assert.equal(ok({ type: "action", payload: [1, 2] }), false);
  assert.equal(ok({ type: "action", payload: null }), false);
});

test("limits the handler relies on", () => {
  assert.equal(MAX_ROOM_FRAME_BYTES, 16 * 1024);
  assert.equal(ROOM_FORBIDDEN_CLOSE_CODE, 4403);
});
