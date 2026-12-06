/**
 * Who may join which room.
 *
 * The upgrade handler proves WHO is connecting (ws/auth.ts). It says
 * nothing about WHICH room that account may enter, and a room id is a
 * string the client picks. So every join, from the upgrade URL or from a
 * `join-room` frame, is checked here first, and the answer is "no" unless
 * a rule says yes.
 *
 * The default rule allows two kinds of room:
 *
 *   user:<own user id>   one account's own devices
 *   public:<name>        open to every signed-in account, by its name
 *
 * Everything else is refused until the app registers its own rule, once,
 * at startup:
 *
 *   setRoomAccess(async ({ roomId, userId }) => {
 *     if (await defaultRoomAccess({ roomId, userId })) return true;
 *     const gameId = roomId.startsWith("game:") ? roomId.slice(5) : null;
 *     return gameId !== null && (await isPlayer(gameId, userId));
 *   });
 *
 * The check runs when a socket joins. It is not asked again while the
 * socket stays in the room: when an account loses access, close its
 * sockets (they rejoin through this check) or keep the room's data behind
 * the same rule on the HTTP side. Never put anything in a room broadcast
 * that the room's members may not all read.
 */

import { ROOM_ID_PATTERN } from "@starter/shared";

export interface RoomAccessRequest {
  roomId: string;
  userId: string;
}

export type RoomAccessCheck = (request: RoomAccessRequest) => boolean | Promise<boolean>;

export function defaultRoomAccess({ roomId, userId }: RoomAccessRequest): boolean {
  return roomId === `user:${userId}` || roomId.startsWith("public:");
}

let check: RoomAccessCheck = defaultRoomAccess;

/** Replace the rule. Call it once, before the server listens. */
export function setRoomAccess(next: RoomAccessCheck): void {
  check = next;
}

/** True only for a well-formed room id the current rule allows. A rule
 *  that throws refuses: an unavailable database must not open a room. */
export async function canJoinRoom(request: RoomAccessRequest): Promise<boolean> {
  if (!request.userId || !ROOM_ID_PATTERN.test(request.roomId)) return false;
  try {
    return (await check(request)) === true;
  } catch (error) {
    console.error("[ws] Room access check failed:", error);
    return false;
  }
}

/** Tests only. */
export function _resetRoomAccess(): void {
  check = defaultRoomAccess;
}
