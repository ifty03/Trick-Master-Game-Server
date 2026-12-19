// Watching a game in progress. Spectators see the table as everyone does: the
// cards played, bids, tricks and scores, never anyone's hand (the server only
// ever sends a player their own hand, and a spectator has none).
import mongoose from "mongoose";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { Profile } from "../models/Profile.js";
import { GameState } from "../models/GameState.js";
import { isBotId } from "../lib/bots.js";
import { friendIds } from "./friendService.js";
import { whoBlocked } from "./safetyService.js";

/** At most this many people watch one table. */
export const MAX_SPECTATORS = 20;

/** Why someone can't watch, in words the app can show. */
export const WATCH_REFUSALS = {
  not_found: "That game isn't on any more.",
  not_started: "The game hasn't started yet. Join the table instead!",
  ended: "That game has finished.",
  seated: "You're playing at this table.",
  off: "The host turned off spectators for this game.",
  private: "This game is private. You can watch if you're friends with a player or have the table code.",
  full: "Too many people are watching this game right now.",
} as const;
export type WatchRefusal = keyof typeof WATCH_REFUSALS;

export class WatchError extends Error {
  constructor(public code: WatchRefusal) {
    super(WATCH_REFUSALS[code]);
  }
}

// Who is watching which table, from the live sockets: { roomId: { userId: sockets } }.
const watchers = new Map<string, Map<string, number>>();

export function addWatcher(roomId: string, userId: string) {
  const m = watchers.get(roomId) ?? new Map<string, number>();
  m.set(userId, (m.get(userId) ?? 0) + 1);
  watchers.set(roomId, m);
}

export function removeWatcher(roomId: string, userId: string) {
  const m = watchers.get(roomId);
  if (!m) return;
  const left = (m.get(userId) ?? 1) - 1;
  if (left > 0) m.set(userId, left);
  else m.delete(userId);
  if (!m.size) watchers.delete(roomId);
}

export const spectatorIds = (roomId: string) => [...(watchers.get(roomId)?.keys() ?? [])];
export const spectatorCount = (roomId: string) => watchers.get(roomId)?.size ?? 0;
export const isWatching = (roomId: string, userId: string) => !!watchers.get(roomId)?.has(userId);

/** For tests. */
export function clearWatchers() {
  watchers.clear();
}

const isOpen = (room: { password?: string | null; friendsOnly?: boolean | null }) => !room.password && !room.friendsOnly;

/**
 * May this person watch this game? Open tables: anyone. Private and
 * friends-only tables: friends of a player, people invited to it, or anyone
 * with the table code. Never someone a player has blocked (or who blocked one).
 */
export async function checkWatch(roomId: string, userId: string, code?: unknown) {
  if (!mongoose.isValidObjectId(roomId)) throw new WatchError("not_found");
  const room = await Room.findById(roomId);
  if (!room || room.practice) throw new WatchError("not_found");
  if (room.status === "waiting") throw new WatchError("not_started");
  if (room.status !== "playing") throw new WatchError("ended");

  const seats = await RoomPlayer.find({ roomId: room._id }).sort({ seatOrder: 1 });
  const me = seats.find((p) => p.clerkUserId === userId);
  if (me && me.status !== "left") throw new WatchError("seated");
  if (room.allowSpectators === false) throw new WatchError("off");

  const humans = seats.map((p) => p.clerkUserId).filter((id) => !isBotId(id) && id !== userId);
  // Blocks work both ways, and look like a private game (no hint who blocked whom).
  const [blockedMe, mine] = await Promise.all([
    whoBlocked(userId, humans),
    Profile.findOne({ clerkUserId: userId }).select("blockedIds").lean(),
  ]);
  const iBlocked = new Set((mine as { blockedIds?: string[] } | null)?.blockedIds ?? []);
  if (blockedMe.size || humans.some((id) => iBlocked.has(id))) throw new WatchError("private");

  if (!isOpen(room) && !me) {
    const withCode = typeof code === "string" && !!room.shortId && code.trim().toUpperCase() === room.shortId.toUpperCase();
    const invited = (room.invitedIds ?? []).includes(userId);
    const friends = withCode || invited ? null : new Set(await friendIds(userId));
    if (!withCode && !invited && !humans.some((id) => friends?.has(id))) throw new WatchError("private");
  }

  if (!isWatching(roomId, userId) && spectatorCount(roomId) >= MAX_SPECTATORS) throw new WatchError("full");
  return { room, seats };
}

/**
 * Games you could watch right now: your friends' first, then open tables.
 * Private games without a friend in them aren't listed (their code is never
 * sent here, so being listed never lets anyone in).
 */
export async function liveTables(userId: string) {
  const rooms = await Room.find({ status: "playing", practice: { $ne: true }, allowSpectators: { $ne: false } })
    .sort({ updatedAt: -1 })
    .limit(200)
    .lean();
  if (!rooms.length) return [];
  const ids = rooms.map((r) => r._id);
  // Only games still being played (not abandoned ones waiting to be cleaned up).
  const states = await GameState.find({ roomId: { $in: ids }, phase: { $ne: "finished" }, updatedAt: { $gt: new Date(Date.now() - 10 * 60_000) } })
    .select("roomId")
    .lean();
  const live = new Set(states.map((s) => String(s.roomId)));
  const seats = await RoomPlayer.find({ roomId: { $in: ids }, status: { $ne: "left" } })
    .sort({ seatOrder: 1 })
    .select("roomId clerkUserId username avatarUrl")
    .lean();
  const friends = new Set(await friendIds(userId));
  const blockedMe = await whoBlocked(userId, [...new Set(seats.map((s) => s.clerkUserId))]);
  const mine = await Profile.findOne({ clerkUserId: userId }).select("blockedIds").lean();
  const iBlocked = new Set((mine as { blockedIds?: string[] } | null)?.blockedIds ?? []);

  const out = [];
  for (const r of rooms) {
    const id = String(r._id);
    if (!live.has(id)) continue;
    const at = seats.filter((s) => String(s.roomId) === id);
    if (!at.length || at.some((s) => s.clerkUserId === userId)) continue;
    if (at.some((s) => blockedMe.has(s.clerkUserId) || iBlocked.has(s.clerkUserId))) continue;
    const friendsHere = at.filter((s) => friends.has(s.clerkUserId));
    if (!isOpen(r) && !friendsHere.length) continue;
    out.push({
      room_id: id,
      name: r.name,
      round: r.currentRound ?? 1,
      total_rounds: r.totalRounds,
      is_private: !isOpen(r),
      spectators: spectatorCount(id),
      full: spectatorCount(id) >= MAX_SPECTATORS,
      players: at.map((s) => ({
        clerk_user_id: s.clerkUserId,
        username: s.username,
        avatar_url: (s as { avatarUrl?: string }).avatarUrl ?? null,
        friend: friends.has(s.clerkUserId),
      })),
      friends: friendsHere.length,
    });
  }
  // Friends' games first, then the busiest.
  out.sort((a, b) => b.friends - a.friends || b.spectators - a.spectators);
  return out.slice(0, 30);
}
