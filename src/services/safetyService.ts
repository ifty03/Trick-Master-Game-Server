// Report and block: what Apple and Google ask for when players can see names
// and tables made by strangers.
import { Profile } from "../models/Profile.js";
import { forgetPair } from "./friendService.js";
import { Report } from "../models/Report.js";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { cleanName } from "../lib/names.js";
import { isBotId } from "../lib/bots.js";

export const REPORT_REASONS = ["name", "behaviour", "cheating", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
const MAX_BLOCKED = 500;

export async function report(
  reporterId: string,
  o: { targetUserId?: unknown; roomId?: unknown; reason?: unknown; note?: unknown }
) {
  const reason = REPORT_REASONS.includes(o.reason as ReportReason) ? (o.reason as ReportReason) : null;
  if (!reason) throw new Error("Pick a reason");
  const targetUserId = typeof o.targetUserId === "string" && o.targetUserId ? o.targetUserId.slice(0, 200) : null;
  const roomId = typeof o.roomId === "string" && /^[a-f0-9]{24}$/i.test(o.roomId) ? o.roomId : null;
  if (!targetUserId && !roomId) throw new Error("Nothing to report");
  if (targetUserId === reporterId) throw new Error("You can't report yourself");
  if (targetUserId && isBotId(targetUserId)) throw new Error("That's a bot");

  const [target, room] = await Promise.all([
    targetUserId ? Profile.findOne({ clerkUserId: targetUserId }).select("username").lean() : null,
    roomId ? Room.findById(roomId).select("name").lean() : null,
  ]);
  let targetName = target?.username ?? "";
  if (!targetName && targetUserId && roomId) {
    targetName = (await RoomPlayer.findOne({ roomId, clerkUserId: targetUserId }).select("username").lean())?.username ?? "";
  }
  await Report.create({
    reporterId,
    targetUserId,
    roomId,
    targetName,
    roomName: room?.name ?? "",
    reason,
    note: cleanName(o.note, 500),
  });
}

export async function blockedBy(userId: string): Promise<string[]> {
  const me = await Profile.findOne({ clerkUserId: userId }).select("blockedIds").lean();
  return (me?.blockedIds as string[] | undefined) ?? [];
}

export async function block(userId: string, targetId: unknown) {
  if (typeof targetId !== "string" || !targetId || targetId.length > 200) throw new Error("Invalid player");
  if (targetId === userId) throw new Error("You can't block yourself");
  if (isBotId(targetId)) throw new Error("That's a bot");
  const r = await Profile.updateOne(
    { clerkUserId: userId, [`blockedIds.${MAX_BLOCKED - 1}`]: { $exists: false } },
    { $addToSet: { blockedIds: targetId } }
  );
  if (!r.matchedCount) throw new Error("Your block list is full");
  // Blocking someone also ends any friendship or request between you.
  await forgetPair(userId, targetId);
}

export async function unblock(userId: string, targetId: string) {
  await Profile.updateOne({ clerkUserId: userId }, { $pull: { blockedIds: targetId } });
}

/** Blocked players with their current names, for the Settings list. */
export async function blockedList(userId: string) {
  const ids = await blockedBy(userId);
  const profiles = await Profile.find({ clerkUserId: { $in: ids } }).select("clerkUserId username").lean();
  return ids.map((id) => ({ clerk_user_id: id, username: profiles.find((p) => p.clerkUserId === id)?.username ?? "Player" }));
}

/** Of these players, the ones who blocked `fromId` (they get no invites from them). */
export async function whoBlocked(fromId: string, userIds: string[]) {
  const rows = await Profile.find({ clerkUserId: { $in: userIds }, blockedIds: fromId }).select("clerkUserId").lean();
  return new Set(rows.map((r) => r.clerkUserId));
}
