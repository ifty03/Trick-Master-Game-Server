// Creating tables and inviting players. Used by "create table" and "rematch".
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { Profile } from "../models/Profile.js";
import { GameHistory } from "../models/GameHistory.js";
import { generateShortId } from "../lib/gameLogic.js";
import { emitLobbyUpdate, emitRoomUpdate, emitToRoom, emitToUser } from "../socket/index.js";
import { spectatorIds } from "./watchService.js";
import { sendPush } from "./pushService.js";
import { BOT_NAMES, BOT_PREFIX, isBotId, MAX_BOTS, botLevelOf, type BotLevel } from "../lib/bots.js";
import * as gameService from "./gameService.js";
import { blockedBy, whoBlocked } from "./safetyService.js";
import { INVITE_TTL_MS, withdrawInvites } from "./inviteService.js";

/** A waiting table nobody starts is removed after this long. */
export const WAITING_ROOM_TTL_MS = 10 * 60 * 1000;
const MAX_INVITED = 30;

export interface NewRoom {
  name: string;
  creatorId: string;
  username: string;
  cardsPerPlayer: number;
  totalRounds: number;
  /** Already hashed. */
  passwordHash: string | null;
  roastMode: boolean;
  challengeMode: boolean;
  invitedIds?: string[];
  rematchOf?: unknown;
  practice?: boolean;
  friendsOnly?: boolean;
  allowSpectators?: boolean;
  botLevel?: BotLevel;
}

async function freeShortId() {
  let shortId = generateShortId();
  for (let attempt = 0; attempt < 5; attempt++) {
    if (!(await Room.exists({ shortId }))) break;
    shortId = generateShortId();
  }
  return shortId;
}

export async function createRoom(o: NewRoom) {
  const room = await Room.create({
    name: o.name,
    creatorId: o.creatorId,
    status: "waiting",
    cardsPerPlayer: o.cardsPerPlayer,
    totalRounds: o.totalRounds,
    currentRound: 0,
    password: o.passwordHash,
    shortId: await freeShortId(),
    roastMode: o.roastMode,
    challengeMode: o.challengeMode,
    invitedIds: (o.invitedIds ?? []).slice(0, MAX_INVITED),
    rematchOf: o.rematchOf ?? null,
    practice: !!o.practice,
    friendsOnly: !!o.friendsOnly,
    allowSpectators: o.allowSpectators !== false,
    botLevel: botLevelOf(o.botLevel),
  });
  const profile = await Profile.findOne({ clerkUserId: o.creatorId });
  const player = await RoomPlayer.create({
    roomId: room._id,
    clerkUserId: o.creatorId,
    username: o.username,
    avatarUrl: profile?.avatarUrl || "",
    seatOrder: 1,
  });
  if (!o.practice) {
    emitLobbyUpdate();
    scheduleIdleDelete(String(room._id));
  }
  return { room, player };
}

function scheduleIdleDelete(roomId: string) {
  const t = setTimeout(async () => {
    try {
      const current = await Room.findById(roomId);
      if (current && current.status === "waiting") {
        const seated = (await RoomPlayer.find({ roomId }).select("clerkUserId").lean()).map((p) => p.clerkUserId);
        await Room.deleteOne({ _id: roomId });
        withdrawInvites(roomId, current.invitedIds, seated, "closed");
        await RoomPlayer.deleteMany({ roomId });
        emitRoomUpdate(roomId, { status: "deleted" });
        emitLobbyUpdate();
        console.log(`[AutoDelete] Room ${roomId} deleted due to inactivity.`);
      }
    } catch (err) {
      console.error(`[AutoDelete] Error deleting room ${roomId}:`, err);
    }
  }, WAITING_ROOM_TTL_MS);
  t.unref?.();
}

export interface InviteNote {
  room_id: string;
  room_name: string;
  short_id: string | null;
  from_id: string;
  from_name: string;
  rematch?: boolean;
  friends_only?: boolean;
  /** When the invite lapses (the table closes if nobody starts it). */
  expires_at?: string;
}

/** Tell invited players: live on their personal channel, and by push if they have it. */
export async function notifyInvited(userIds: string[], note: InviteNote) {
  for (const uid of userIds) emitToUser(uid, "invite", note);
  await sendPush(userIds, {
    title: note.rematch ? "Rematch!" : "You're invited",
    body: note.rematch ? `${note.from_name} wants a rematch at ${note.room_name}` : `${note.from_name} invited you to ${note.room_name}`,
    data: { type: "invite", room_id: note.room_id, expires_at: note.expires_at ?? null },
    categoryId: "invite",
    channelId: "invites",
    interruptionLevel: "time-sensitive",
    // Never deliver an invite after it has lapsed.
    ttl: note.expires_at ? Math.max(30, Math.round((Date.parse(note.expires_at) - Date.now()) / 1000)) : INVITE_TTL_MS / 1000,
  }).catch((err) => console.error("[Push] invite failed:", err));
}

/** Invite players to a waiting table. Only someone at the table can invite. */
export async function invite(roomId: string, fromId: string, userIds: string[]) {
  const room = await Room.findById(roomId);
  if (!room) throw new Error("Room not found");
  if (room.status !== "waiting") throw new Error("Game already started");
  const me = await RoomPlayer.findOne({ roomId, clerkUserId: fromId });
  if (!me) throw new Error("You are not at this table");
  const ids = [...new Set(userIds.filter((u) => typeof u === "string" && u && u !== fromId))].slice(0, MAX_INVITED);
  if (!ids.length) throw new Error("Nobody to invite");
  // Players who blocked you get no invite (and aren't told why).
  const blockers = await whoBlocked(fromId, ids);
  const reach = ids.filter((id) => !blockers.has(id));
  // Asking again clears an earlier "no".
  await Room.updateOne({ _id: roomId }, { $addToSet: { invitedIds: { $each: ids } }, $pull: { declinedIds: { $in: ids } } });
  emitToRoom(roomId, "invites", {});
  if (reach.length) await notifyInvited(reach, {
    room_id: roomId,
    room_name: room.name,
    short_id: room.shortId ?? null,
    from_id: fromId,
    from_name: me.username,
    friends_only: !!room.friendsOnly,
    expires_at: inviteExpiry(room),
  });
  return ids;
}

/** When invites to this waiting table lapse. */
export function inviteExpiry(room: { createdAt?: Date | null }) {
  const born = room.createdAt ? new Date(room.createdAt).getTime() : Date.now();
  return new Date(born + WAITING_ROOM_TTL_MS).toISOString();
}

/** An invited player says no: the table is told so the host isn't left waiting. */
export async function declineInvite(roomId: string, userId: string) {
  const room = await Room.findOneAndUpdate(
    { _id: roomId, status: "waiting", invitedIds: userId },
    { $pull: { invitedIds: userId }, $addToSet: { declinedIds: userId } },
    { new: true },
  );
  if (!room) return false; // already started, closed, or never invited: nothing to do
  const name = (await Profile.findOne({ clerkUserId: userId }).select("username").lean())?.username ?? "A player";
  emitToRoom(roomId, "invites", { declined: { user_id: userId, username: name } });
  return true;
}

/** Who has been invited to a table and who said no (for the people sitting at it). */
export async function inviteStatus(roomId: string) {
  const room = await Room.findById(roomId).select("invitedIds declinedIds").lean();
  return { invited: room?.invitedIds ?? [], declined: room?.declinedIds ?? [] };
}

/**
 * Start a rematch of a finished game: a new table with the same settings,
 * hosted by whoever asked, with everyone else from the game invited. Only one
 * rematch per game: if one already exists (and hasn't started), you get that.
 */
export async function rematch(oldRoomId: string, userId: string, username: string) {
  const h = await GameHistory.findOne({ roomId: oldRoomId }).select("+password");
  if (!h) throw new Error("That game isn't finished");
  if (!h.players.some((p) => p.clerkUserId === userId)) throw new Error("You didn't play in that game");

  // Practice: just deal a fresh practice game with the same bots.
  const botCount = h.players.filter((p) => isBotId(p.clerkUserId)).length;
  if (botCount > 0) {
    const { room } = await createPractice({
      userId,
      username,
      bots: botCount,
      cardsPerPlayer: h.cardsPerPlayer,
      totalRounds: h.totalRounds,
      roastMode: !!h.roastMode,
      challengeMode: !!(h as unknown as { challengeMode?: boolean }).challengeMode,
      botLevel: botLevelOf(h.botLevel),
    });
    return { room, created: true };
  }

  const existing = h.rematchRoomId ? await Room.findById(h.rematchRoomId) : null;
  if (existing && existing.status === "waiting") return { room: existing, created: false };

  const others = h.players.map((p) => p.clerkUserId).filter((u) => u !== userId);
  // People who watched the game get a seat offer too (no password needed),
  // unless they or a player blocked the other.
  const watched = spectatorIds(oldRoomId).filter((id) => id !== userId && !others.includes(id));
  const watchBlocked = watched.length ? await whoBlocked(userId, watched) : new Set<string>();
  const watchers = watched.filter((id) => !watchBlocked.has(id));
  const { room } = await createRoom({
    name: h.roomName,
    creatorId: userId,
    username,
    cardsPerPlayer: h.cardsPerPlayer,
    totalRounds: h.totalRounds,
    passwordHash: (h as unknown as { password?: string | null }).password ?? null,
    roastMode: !!h.roastMode,
    challengeMode: !!(h as unknown as { challengeMode?: boolean }).challengeMode,
    invitedIds: [...others, ...watchers],
    rematchOf: h.roomId,
    // A friends-only game's rematch stays friends-only (and keeps the spectator switch).
    friendsOnly: !!(h as unknown as { friendsOnly?: boolean }).friendsOnly,
    allowSpectators: (h as unknown as { allowSpectators?: boolean }).allowSpectators !== false,
  });

  // Two players can press Rematch at once: the first one to claim the game wins.
  const claimed = await GameHistory.findOneAndUpdate(
    { _id: h._id, rematchRoomId: h.rematchRoomId ?? null },
    { $set: { rematchRoomId: room._id } },
    { new: true }
  );
  if (!claimed) {
    await Room.deleteOne({ _id: room._id });
    await RoomPlayer.deleteMany({ roomId: room._id });
    emitLobbyUpdate();
    const fresh = await GameHistory.findOne({ roomId: oldRoomId });
    const winner = fresh?.rematchRoomId ? await Room.findById(fresh.rematchRoomId) : null;
    if (!winner) throw new Error("Could not start the rematch, try again");
    return { room: winner, created: false };
  }

  const note: InviteNote = {
    room_id: String(room._id),
    room_name: room.name,
    short_id: room.shortId ?? null,
    from_id: userId,
    from_name: username,
    rematch: true,
    expires_at: inviteExpiry(room),
  };
  // Players still on the leaderboard are in the old game's channel.
  emitToRoom(oldRoomId, "rematch", note);
  const blockers = await whoBlocked(userId, others);
  await notifyInvited(others.filter((id) => !blockers.has(id)), note);
  return { room, created: true };
}

/** A practice game: you against 1–5 bots, started at once. */
export async function createPractice(o: {
  userId: string;
  username: string;
  bots: number;
  cardsPerPlayer: number;
  totalRounds: number;
  roastMode: boolean;
  challengeMode: boolean;
  botLevel?: BotLevel;
}) {
  const bots = Math.min(MAX_BOTS, Math.max(1, Math.floor(o.bots)));
  const { room } = await createRoom({
    name: "Practice",
    creatorId: o.userId,
    username: o.username,
    cardsPerPlayer: o.cardsPerPlayer,
    totalRounds: o.totalRounds,
    passwordHash: null,
    roastMode: o.roastMode,
    challengeMode: o.challengeMode,
    practice: true,
    botLevel: o.botLevel,
  });
  const roomId = String(room._id);
  for (let i = 0; i < bots; i++) {
    await RoomPlayer.create({
      roomId: room._id,
      clerkUserId: `${BOT_PREFIX}${roomId}:${i + 1}`,
      username: BOT_NAMES[i],
      avatarUrl: "",
      seatOrder: i + 2,
      status: "autopilot",
    });
  }
  const gameState = await gameService.startGame(roomId, o.userId);
  return { room: (await Room.findById(roomId))!, gameState };
}

/** People you've played with lately, most recent first. */
export async function recentPlayers(userId: string, limit = 20) {
  const games = await GameHistory.find({ "players.clerkUserId": userId })
    .sort({ completedAt: -1 })
    .limit(50)
    .select("players completedAt")
    .lean();
  const seen = new Map<string, { clerk_user_id: string; username: string; games: number; last_played: Date }>();
  for (const g of games) {
    for (const p of g.players) {
      if (p.clerkUserId === userId || isBotId(p.clerkUserId)) continue;
      const cur = seen.get(p.clerkUserId);
      if (cur) cur.games += 1;
      else seen.set(p.clerkUserId, { clerk_user_id: p.clerkUserId, username: p.username, games: 1, last_played: (g as unknown as { completedAt: Date }).completedAt });
    }
  }
  const blocked = new Set(await blockedBy(userId));
  const list = [...seen.values()].filter((x) => !blocked.has(x.clerk_user_id)).slice(0, limit);
  const profiles = await Profile.find({ clerkUserId: { $in: list.map((x) => x.clerk_user_id) } })
    .select("clerkUserId avatarUrl username")
    .lean();
  return list.map((x) => {
    const pr = profiles.find((p) => p.clerkUserId === x.clerk_user_id);
    return { ...x, username: pr?.username || x.username, avatar_url: pr?.avatarUrl || "", last_played: x.last_played.toISOString() };
  });
}
