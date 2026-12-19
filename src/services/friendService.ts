// Friends: requests, accepting, removing, the friends list with what each friend is
// doing, and search. Every change is pushed live to both players' personal channels
// ("friends" event) so open screens refresh, and new requests/acceptances also go
// out as push notifications.
import { randomInt } from "node:crypto";
import { Friendship } from "../models/Friendship.js";
import { Profile } from "../models/Profile.js";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { GameState } from "../models/GameState.js";
import { isBotId } from "../lib/bots.js";
import { isStale } from "../lib/deadlines.js";
import { escapeRegex } from "../lib/names.js";
import { emitToUser } from "../socket/index.js";
import { sendPush } from "./pushService.js";

export const MAX_FRIENDS = 200;
export const MAX_OUTGOING = 50;
export const DAILY_REQUESTS = 30;
export const RESEND_AFTER_DECLINE_MS = 7 * 24 * 60 * 60_000;
/** A waiting table older than this is treated as abandoned. */
const TABLE_MAX_AGE_MS = 6 * 60 * 60_000;

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
const CODE_LENGTH = 6;

export class FriendError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

// ── Online lookup (set by the socket layer, so this file has no socket state) ──
export type Online = "online" | "away";
let onlineLookup: (ids: string[]) => Map<string, Online> = () => new Map();
export const setOnlineLookup = (fn: typeof onlineLookup) => {
  onlineLookup = fn;
};

const pair = (x: string, y: string) => (x < y ? { a: x, b: y } : { a: y, b: x });
const other = (f: { a: string; b: string }, me: string) => (f.a === me ? f.b : f.a);
const mine = (me: string) => ({ $or: [{ a: me }, { b: me }] });

export function normalizeCode(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const c = v.toUpperCase().replace(/[\s-]/g, "");
  return c.length === CODE_LENGTH && [...c].every((ch) => CODE_ALPHABET.includes(ch)) ? c : null;
}

/** The player's friend code, made the first time it's needed. */
export async function friendCode(userId: string): Promise<string> {
  const p = await Profile.findOne({ clerkUserId: userId }).select("friendCode").lean();
  if (!p) throw new FriendError("Profile not found", 404);
  if (p.friendCode) return p.friendCode as string;
  for (let i = 0; i < 8; i++) {
    const code = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
    try {
      const r = await Profile.updateOne({ clerkUserId: userId, friendCode: { $exists: false } }, { $set: { friendCode: code } });
      if (r.modifiedCount) return code;
      // Someone else's request set it meanwhile.
      const again = await Profile.findOne({ clerkUserId: userId }).select("friendCode").lean();
      if (again?.friendCode) return again.friendCode as string;
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e; // 11000: code taken, try another
    }
  }
  throw new FriendError("Could not make a friend code, try again", 500);
}

interface PlayerCard {
  clerk_user_id: string;
  username: string;
  avatar_url: string;
}
async function cards(ids: string[]): Promise<Map<string, PlayerCard>> {
  const rows = await Profile.find({ clerkUserId: { $in: ids } }).select("clerkUserId username avatarUrl lastSeenAt").lean();
  return new Map(
    rows.map((p) => [p.clerkUserId, { clerk_user_id: p.clerkUserId, username: p.username, avatar_url: (p.avatarUrl as string) ?? "" }]),
  );
}

async function blockedEitherWay(x: string, y: string) {
  return !!(await Profile.exists({
    $or: [
      { clerkUserId: x, blockedIds: y },
      { clerkUserId: y, blockedIds: x },
    ],
  }));
}

const friendsCount = (userId: string) => Friendship.countDocuments({ ...mine(userId), status: "accepted" });

function notifyBoth(x: string, y: string) {
  emitToUser(x, "friends", {});
  emitToUser(y, "friends", {});
}

/** Find who a request is for: by user id, friend code or exact username. */
async function resolveTarget(target: { user_id?: unknown; code?: unknown; username?: unknown }) {
  if (typeof target.user_id === "string" && target.user_id && target.user_id.length < 200) {
    return Profile.findOne({ clerkUserId: target.user_id }).select("clerkUserId username").lean();
  }
  const code = normalizeCode(target.code);
  if (code) return Profile.findOne({ friendCode: code }).select("clerkUserId username").lean();
  if (typeof target.username === "string" && target.username.trim().length >= 2) {
    return Profile.findOne({ username: new RegExp(`^${escapeRegex(target.username.trim().slice(0, 40))}$`, "i") })
      .select("clerkUserId username")
      .lean();
  }
  throw new FriendError("Say who to add");
}

/**
 * Send a friend request. If they already asked you, this accepts theirs instead.
 * Returns "sent" or "friends".
 */
export async function sendRequest(me: string, target: { user_id?: unknown; code?: unknown; username?: unknown }) {
  const to = await resolveTarget(target);
  if (!to) throw new FriendError("No player found", 404);
  const them = to.clerkUserId as string;
  if (them === me) throw new FriendError("That's you!");
  if (isBotId(them)) throw new FriendError("Bots can't be friends");
  if (await blockedEitherWay(me, them)) throw new FriendError("You can't add this player");

  const { a, b } = pair(me, them);
  const existing = await Friendship.findOne({ a, b });
  if (existing?.status === "accepted") throw new FriendError("You're already friends", 409);
  if (existing?.status === "pending" && existing.requesterId === me) throw new FriendError("Request already sent", 409);
  if (existing?.status === "pending") return { result: "friends" as const, ...(await accept(me, String(existing._id))) };
  if (existing?.status === "declined" && existing.requesterId === me) {
    const since = Date.now() - new Date(existing.respondedAt ?? existing.updatedAt).getTime();
    if (since < RESEND_AFTER_DECLINE_MS) throw new FriendError("You can send another request later", 429);
  }

  if ((await friendsCount(me)) >= MAX_FRIENDS) throw new FriendError(`You can have up to ${MAX_FRIENDS} friends`, 409);
  if ((await friendsCount(them)) >= MAX_FRIENDS) throw new FriendError("Their friends list is full", 409);
  const outgoing = await Friendship.countDocuments({ requesterId: me, status: "pending" });
  if (outgoing >= MAX_OUTGOING) throw new FriendError("Too many requests waiting. Cancel some first", 429);
  const today = await Friendship.countDocuments({ requesterId: me, createdAt: { $gt: new Date(Date.now() - 24 * 60 * 60_000) } });
  if (today >= DAILY_REQUESTS) throw new FriendError("That's enough requests for today", 429);

  try {
    if (existing) {
      // A declined request becomes a new one (from whoever is asking now).
      await Friendship.updateOne(
        { _id: existing._id, status: "declined" },
        { $set: { requesterId: me, status: "pending", respondedAt: null, createdAt: new Date() } },
      );
    } else {
      await Friendship.create({ a, b, requesterId: me, status: "pending" });
    }
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new FriendError("Request already sent", 409);
    throw e;
  }

  const meName = (await Profile.findOne({ clerkUserId: me }).select("username").lean())?.username ?? "Someone";
  notifyBoth(me, them);
  sendPush([them], {
    title: "Friend request",
    body: `${meName} wants to be your friend`,
    data: { type: "friend_request" },
  }).catch((err) => console.error("[Push] friend request failed:", err));
  return { result: "sent" as const, friend: { clerk_user_id: them, username: to.username as string } };
}

/** Accept a request sent to you. */
export async function accept(me: string, requestId: string) {
  const f = await Friendship.findById(requestId).catch(() => null);
  if (!f || f.status !== "pending" || (f.a !== me && f.b !== me) || f.requesterId === me) {
    throw new FriendError("Request not found", 404);
  }
  const them = other(f, me);
  if ((await friendsCount(me)) >= MAX_FRIENDS) throw new FriendError(`You can have up to ${MAX_FRIENDS} friends`, 409);
  if ((await friendsCount(them)) >= MAX_FRIENDS) throw new FriendError("Their friends list is full", 409);
  const r = await Friendship.updateOne({ _id: f._id, status: "pending" }, { $set: { status: "accepted", respondedAt: new Date() } });
  if (!r.modifiedCount) throw new FriendError("Request not found", 404);

  const meName = (await Profile.findOne({ clerkUserId: me }).select("username").lean())?.username ?? "Someone";
  notifyBoth(me, them);
  sendPush([them], {
    title: "New friend",
    body: `${meName} accepted your friend request`,
    data: { type: "friend_accept" },
  }).catch((err) => console.error("[Push] friend accept failed:", err));
  return { friend: (await cards([them])).get(them) ?? null };
}

/** Decline a request sent to you. The sender can't resend it for a week. */
export async function decline(me: string, requestId: string) {
  const f = await Friendship.findById(requestId).catch(() => null);
  if (!f || f.status !== "pending" || (f.a !== me && f.b !== me) || f.requesterId === me) {
    throw new FriendError("Request not found", 404);
  }
  await Friendship.updateOne({ _id: f._id, status: "pending" }, { $set: { status: "declined", respondedAt: new Date() } });
  notifyBoth(me, other(f, me));
}

/** Take back a request you sent. */
export async function cancel(me: string, requestId: string) {
  const f = await Friendship.findById(requestId).catch(() => null);
  if (!f || f.status !== "pending" || f.requesterId !== me) throw new FriendError("Request not found", 404);
  await Friendship.deleteOne({ _id: f._id, status: "pending" });
  notifyBoth(me, other(f, me));
}

/** Stop being friends (or drop anything pending between you). */
export async function remove(me: string, otherId: string) {
  const { a, b } = pair(me, otherId);
  const r = await Friendship.deleteOne({ a, b, status: { $in: ["accepted", "pending"] } });
  if (r.deletedCount) notifyBoth(me, otherId);
}

/** Called when one blocks the other: any friendship or request between them goes. */
export async function forgetPair(x: string, y: string) {
  const { a, b } = pair(x, y);
  const r = await Friendship.deleteOne({ a, b });
  if (r.deletedCount) notifyBoth(x, y);
}

/** Called when an account is deleted. */
export async function forgetUser(userId: string) {
  const rows = await Friendship.find(mine(userId)).select("a b").lean();
  await Friendship.deleteMany(mine(userId));
  for (const f of rows) emitToUser(other(f, userId), "friends", {});
}

export async function friendIds(me: string): Promise<string[]> {
  const rows = await Friendship.find({ ...mine(me), status: "accepted" }).select("a b").lean();
  return rows.map((f) => other(f, me));
}

export async function areFriends(x: string, y: string) {
  return !!(await Friendship.exists({ ...pair(x, y), status: "accepted" }));
}

export type Activity =
  | { kind: "playing"; room_id: string; room_name: string; round: number; total_rounds: number; watchable: boolean }
  | { kind: "table"; room_id: string; room_name: string };

/** What each of these players is doing at a table right now, if anything. */
async function activities(ids: string[]): Promise<Map<string, Activity>> {
  const out = new Map<string, Activity>();
  if (!ids.length) return out;
  const seats = await RoomPlayer.find({ clerkUserId: { $in: ids }, status: { $ne: "left" } }).select("roomId clerkUserId").lean();
  if (!seats.length) return out;
  const rooms = await Room.find({ _id: { $in: seats.map((s) => s.roomId) }, status: { $in: ["waiting", "playing"] } })
    .select("name status currentRound totalRounds createdAt practice allowSpectators")
    .lean();
  const states = await GameState.find({ roomId: { $in: rooms.filter((r) => r.status === "playing").map((r) => r._id) } })
    .select("roomId phase updatedAt")
    .lean();
  const liveGame = new Set(states.filter((g) => g.phase !== "finished" && !isStale(g.updatedAt)).map((g) => String(g.roomId)));
  const now = Date.now();
  for (const s of seats) {
    const room = rooms.find((r) => String(r._id) === String(s.roomId));
    if (!room) continue;
    const id = String(room._id);
    if (room.status === "playing" && liveGame.has(id)) {
      out.set(s.clerkUserId, {
        kind: "playing",
        room_id: id,
        room_name: room.name,
        round: room.currentRound ?? 0,
        total_rounds: room.totalRounds ?? 0,
        // Practice games and games with spectators turned off can't be watched.
        watchable: !room.practice && room.allowSpectators !== false,
      });
    } else if (room.status === "waiting" && now - new Date(room.createdAt as Date).getTime() < TABLE_MAX_AGE_MS && !out.has(s.clerkUserId)) {
      out.set(s.clerkUserId, { kind: "table", room_id: id, room_name: room.name });
    }
  }
  return out;
}

/** Your friend code, friends (online first) and the requests both ways. */
export async function list(me: string) {
  const rows = await Friendship.find({ ...mine(me), status: { $in: ["accepted", "pending"] } }).lean();
  const ids = rows.map((f) => other(f, me));
  const [code, info, profiles] = await Promise.all([
    friendCode(me),
    cards(ids),
    Profile.find({ clerkUserId: { $in: ids } }).select("clerkUserId lastSeenAt").lean(),
  ]);
  const accepted = rows.filter((f) => f.status === "accepted");
  const friendIdsList = accepted.map((f) => other(f, me));
  const online = onlineLookup(friendIdsList);
  const doing = await activities(friendIdsList);
  const seen = new Map(profiles.map((p) => [p.clerkUserId, p.lastSeenAt ? new Date(p.lastSeenAt as Date).toISOString() : null]));

  const rank = { playing: 0, table: 1, online: 2, away: 3, offline: 4 } as const;
  const friends = accepted
    .map((f) => {
      const id = other(f, me);
      const card = info.get(id);
      if (!card) return null; // deleted account
      const act = doing.get(id) ?? null;
      const on = online.get(id);
      const status = act?.kind ?? on ?? "offline";
      return { ...card, status, activity: act, last_seen: seen.get(id) ?? null, since: new Date(f.respondedAt ?? f.updatedAt).toISOString() };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((x, y) => rank[x.status as keyof typeof rank] - rank[y.status as keyof typeof rank] || x.username.localeCompare(y.username));

  const request = (f: (typeof rows)[number]) => {
    const card = info.get(other(f, me));
    return card ? { id: String(f._id), player: card, created_at: new Date(f.createdAt as Date).toISOString() } : null;
  };
  const pending = rows.filter((f) => f.status === "pending");
  return {
    code,
    friends,
    incoming: pending.filter((f) => f.requesterId !== me).map(request).filter(Boolean),
    outgoing: pending.filter((f) => f.requesterId === me).map(request).filter(Boolean),
  };
}

/** Just the number of requests waiting for you (for the badge). */
export const incomingCount = (me: string) =>
  Friendship.countDocuments({ ...mine(me), status: "pending", requesterId: { $ne: me } });

export type Relation = "friends" | "incoming" | "outgoing" | "none";

/** How you're related to each of these players. */
export async function relations(me: string, ids: string[]): Promise<Map<string, Relation>> {
  const pairs = ids.filter((id) => id !== me).map((id) => pair(me, id));
  const out = new Map<string, Relation>(ids.map((id) => [id, "none"]));
  if (!pairs.length) return out;
  const rows = await Friendship.find({ $or: pairs, status: { $in: ["accepted", "pending"] } }).lean();
  for (const f of rows) {
    const id = other(f, me);
    out.set(id, f.status === "accepted" ? "friends" : f.requesterId === me ? "outgoing" : "incoming");
  }
  return out;
}

/** Find players by friend code (exact) or username (starts with), skipping blocks. */
export async function search(me: string, q: unknown) {
  const text = typeof q === "string" ? q.trim().slice(0, 40) : "";
  if (text.length < 2) return [];
  const code = normalizeCode(text);
  const blocked = (await Profile.findOne({ clerkUserId: me }).select("blockedIds").lean())?.blockedIds ?? [];
  const rows = await Profile.find({
    clerkUserId: { $ne: me, $nin: blocked },
    blockedIds: { $ne: me },
    $or: [{ username: new RegExp(`^${escapeRegex(text)}`, "i") }, ...(code ? [{ friendCode: code }] : [])],
  })
    .select("clerkUserId username avatarUrl")
    .limit(10)
    .lean();
  const rel = await relations(
    me,
    rows.map((r) => r.clerkUserId),
  );
  return rows.map((p) => ({
    clerk_user_id: p.clerkUserId,
    username: p.username,
    avatar_url: (p.avatarUrl as string) ?? "",
    relation: rel.get(p.clerkUserId) ?? "none",
  }));
}

/** A player's public card by friend code (for share links). */
export async function byCode(me: string, raw: string) {
  const code = normalizeCode(raw);
  if (!code) throw new FriendError("That code isn't valid", 400);
  const p = await Profile.findOne({ friendCode: code }).select("clerkUserId username avatarUrl blockedIds").lean();
  if (!p || ((p.blockedIds as string[] | undefined) ?? []).includes(me)) throw new FriendError("No player found with that code", 404);
  const rel = p.clerkUserId === me ? "self" : ((await relations(me, [p.clerkUserId])).get(p.clerkUserId) ?? "none");
  return { clerk_user_id: p.clerkUserId, username: p.username, avatar_url: (p.avatarUrl as string) ?? "", relation: rel };
}
