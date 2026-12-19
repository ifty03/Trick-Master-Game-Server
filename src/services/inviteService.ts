// When a table's invites stop being useful (the game started or the table was
// closed), tell everyone who was invited but didn't sit down, so their app can
// hide the invite banner and clear the notification.
import { emitToUser } from "../socket/index.js";

/** How long an invite lasts: the same as an unstarted table (see roomService). */
export const INVITE_TTL_MS = 10 * 60 * 1000;

export function withdrawInvites(roomId: string, invitedIds: string[] | undefined, seatedIds: string[], reason: "started" | "closed") {
  const seated = new Set(seatedIds);
  for (const uid of invitedIds ?? []) {
    if (!seated.has(uid)) emitToUser(uid, "invite:gone", { room_id: roomId, reason });
  }
}
