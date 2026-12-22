import { Router } from "express";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { GameState } from "../models/GameState.js";
import { Profile } from "../models/Profile.js";
import { requireAuth } from "../middleware/auth.js";
import { mapRoom, mapRoomPlayer, viewFor } from "../lib/serialize.js";
import { emitLobbyUpdate, emitRoomPlayers, emitRoomUpdate, endWatching } from "../socket/index.js";
import { checkWatch, liveTables, spectatorCount, WatchError } from "../services/watchService.js";
import * as gameService from "../services/gameService.js";
import { invalidateRoast } from "../services/roastService.js";
import { botLevelOf } from "../lib/bots.js";
import * as roomService from "../services/roomService.js";
import { cleanName, isOffensive, ROOM_NAME_MAX, seatName } from "../lib/names.js";
import { withRoomLock } from "../lib/roomLock.js";
import { rateLimit } from "../lib/rateLimit.js";
import { blockedBy } from "../services/safetyService.js";
import { isStale } from "../lib/deadlines.js";
import { areFriends, friendIds } from "../services/friendService.js";

const createLimit = rateLimit("create", 20, 10 * 60_000);
const joinLimit = rateLimit("join", 30, 60_000); // also slows down password guessing
const inviteLimit = rateLimit("invite", 30, 60_000);
const watchLimit = rateLimit("watch", 60, 60_000);

/** A whole number from the app, clamped to [min, max], or the fallback. */
function intIn(v: unknown, min: number, max: number, fallback: number) {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : fallback;
  return Math.min(max, Math.max(min, n));
}

const router = Router();

router.get("/", requireAuth, async (req, res) => {
  try {
    // ?active=true → return rooms the authenticated user is currently playing in
    if (req.query.active === "true") {
      // Games the player quit ("left") are not offered for rejoining.
      const myPlayers = await RoomPlayer.find({
        clerkUserId: req.auth!.userId,
        status: { $ne: "left" },
      });
      if (!myPlayers.length) { res.json([]); return; }
      const roomIds = myPlayers.map((p) => p.roomId);
      const playing = await Room.find({ _id: { $in: roomIds }, status: "playing" });
      // Only games still going: a state that isn't finished and has moved in the
      // last 30 minutes. Older ones are closed now instead of offered to resume.
      const states = await GameState.find({ roomId: { $in: playing.map((r) => r._id) } }, { roomId: 1, phase: 1, updatedAt: 1 }).lean();
      const live = new Set<string>();
      for (const g of states) {
        const roomId = String(g.roomId);
        if (g.phase === "finished") continue;
        if (isStale(g.updatedAt)) {
          gameService.maintain(roomId).catch((e) => console.error("close stale game error:", e));
          continue;
        }
        live.add(roomId);
      }
      const activeRooms = playing.filter((r) => live.has(String(r._id)));
      const result = activeRooms
        .map((room) => {
          const player = myPlayers.find((p) => String(p.roomId) === String(room._id));
          return player ? { room: mapRoom(room), player: mapRoomPlayer(player) } : null;
        })
        .filter(Boolean);
      res.json(result);
      return;
    }

    const status = (req.query.status as string) || "waiting";
    // Tables hosted by players you blocked are hidden. Friends-only tables show
    // only to the host's friends and to players they invited.
    const me = req.auth!.userId;
    const [blocked, friends] = await Promise.all([blockedBy(me), friendIds(me)]);
    const rooms = await Room.find({
      status: String(status),
      ...(blocked.length ? { creatorId: { $nin: blocked } } : {}),
      $or: [{ friendsOnly: { $ne: true } }, { creatorId: { $in: [me, ...friends] } }, { invitedIds: me }],
    })
      .sort({ createdAt: -1 })
      .limit(20);
    res.json(rooms.map((r) => withCodeFor(r, me, r.creatorId === me)));
  } catch (e) {
    console.error("list rooms error:", e);
    res.status(500).json({ error: "Failed to list rooms" });
  }
});

/**
 * A password table's code lets people watch its game, so only the people at
 * it (and those invited) see the code; they share it on purpose (invite link).
 */
function withCodeFor(room: any, userId: string, seated: boolean) {
  const mapped = mapRoom(room);
  const mayShare = seated || !room.password || (room.invitedIds ?? []).includes(userId);
  return mayShare ? mapped : { ...mapped, short_id: null };
}

// Games you could watch now: friends' games first, then open tables.
router.get("/live", requireAuth, watchLimit, async (req, res) => {
  try {
    res.json({ tables: await liveTables(req.auth!.userId) });
  } catch (e) {
    console.error("live tables error:", e);
    res.status(500).json({ error: "Failed to load live games" });
  }
});

// The table as a spectator sees it (no hands), once they're allowed to watch.
// ?code= is the table code from an invite link (lets you watch a private game).
router.get("/:id/watch", requireAuth, watchLimit, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    const { room, seats } = await checkWatch(roomId, req.auth!.userId, req.query.code);
    const gameState = await gameService.getGameState(roomId);
    res.json({
      room: mapRoom(room),
      players: seats.map((p) => mapRoomPlayer(p)),
      game_state: gameState ? viewFor(gameState, undefined) : null,
      spectators: spectatorCount(roomId),
    });
  } catch (e) {
    if (e instanceof WatchError) {
      res.status(e.code === "not_found" ? 404 : 403).json({ error: e.message, code: e.code });
      return;
    }
    console.error("watch error:", e);
    res.status(500).json({ error: "Failed to load the game" });
  }
});

router.get("/search/:shortId", requireAuth, async (req, res) => {
  try {
    const shortIdStr = String(req.params.shortId).toUpperCase().slice(0, 12);
    const room = await Room.findOne({ shortId: shortIdStr });
    if (!room) {
      res.status(404).json({ error: "Room not found" });
      return;
    }
    res.json(mapRoom(room));
  } catch (e) {
    console.error("search room error:", e);
    res.status(500).json({ error: "Failed to find the room" });
  }
});

router.post("/", requireAuth, createLimit, async (req, res) => {
  try {
    const { name, cards_per_player, total_rounds, password, roast_mode, challenge_mode, friends_only } = req.body as {
      name?: string;
      cards_per_player?: number;
      total_rounds?: number;
      password?: string | null;
      roast_mode?: boolean;
      challenge_mode?: boolean;
      friends_only?: boolean;
    };
    const friendsOnly = friends_only === true;

    const roomName = cleanName(name, ROOM_NAME_MAX);
    if (!roomName) {
      res.status(400).json({ error: "Room name is required" });
      return;
    }
    if (isOffensive(roomName)) {
      res.status(400).json({ error: "Please choose a different table name" });
      return;
    }
    if (typeof password === "string" && password.length > 64) {
      res.status(400).json({ error: "Password is too long" });
      return;
    }

    const cardsPerPlayer = intIn(cards_per_player, 10, 15, 10);
    const totalRounds = intIn(total_rounds, 1, 20, 3);

    const { room, player } = await roomService.createRoom({
      name: roomName,
      creatorId: req.auth!.userId,
      username: await seatName(req.auth!.userId, (req.body as { username?: string }).username),
      cardsPerPlayer,
      totalRounds,
      // A friends-only table needs no password: being a friend (or invited) is the key.
      passwordHash: !friendsOnly && password?.trim() ? await bcrypt.hash(password.trim(), 10) : null,
      friendsOnly,
      // Roast moments are for friends: on by default only for private tables.
      // Off unless the host turns it on.
      roastMode: roast_mode === true,
      challengeMode: challenge_mode === true,
    });

    res.status(201).json({
      room: mapRoom(room),
      player: mapRoomPlayer(player),
    });
  } catch (e) {
    console.error("create room error:", e);
    res.status(500).json({ error: "Failed to create room" });
  }
});


router.post("/:id/disconnect", requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      res.status(400).json({ error: "Invalid room id" }); return;
    }
    const roomId = req.params.id as string;
    const userId = req.auth!.userId;

    // The player stays seated; the autopilot covers their turns until they return.
    await gameService.setPlayerAway(roomId, userId);
    res.json({ ok: true });
  } catch (e) {
    console.error("disconnect error:", e);
    res.status(500).json({ error: "Failed to register disconnect" });
  }
});

router.post("/:id/quit", requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      res.status(400).json({ error: "Invalid room id" }); return;
    }
    const roomId = req.params.id as string;
    const userId = req.auth!.userId;
    const room = await Room.findById(roomId);

    if (room?.status === "playing") {
      await gameService.leaveGame(roomId, userId);
    } else {
      await RoomPlayer.deleteOne({ roomId, clerkUserId: userId });
      const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
      emitRoomPlayers(roomId, players.map((p) => mapRoomPlayer(p)));
      emitLobbyUpdate();
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("quit error:", e);
    res.status(500).json({ error: "Failed to quit" });
  }
});

router.get("/:id", requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }

    const room = await Room.findById(req.params.id);
    if (!room) {
      res.status(404).json({ error: "Room not found" });
      return;
    }

    const players = await RoomPlayer.find({ roomId: room._id }).sort({ seatOrder: 1 });
    const gameState = await gameService.getGameState(String(room._id));
    // Who was invited and who said no: only for the people at the table.
    const seated = players.some((p) => p.clerkUserId === req.auth!.userId);

    res.json({
      room: withCodeFor(room, req.auth!.userId, seated),
      invites: seated && room.status === "waiting" ? { invited: room.invitedIds ?? [], declined: room.declinedIds ?? [] } : undefined,
      players: players.map((p) => mapRoomPlayer(p)),
      // Only your own hand; someone not at the table sees no hands.
      game_state: gameState ? viewFor(gameState, req.auth!.userId) : null,
    });
  } catch (e) {
    console.error("get room error:", e);
    res.status(500).json({ error: "Failed to load the room" });
  }
});

// Invite players (from your recent players) to this waiting table.
router.post("/:id/invite", requireAuth, inviteLimit, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }
    const ids = (req.body as { user_ids?: unknown })?.user_ids;
    if (!Array.isArray(ids)) {
      res.status(400).json({ error: "user_ids must be a list" });
      return;
    }
    const invited = await roomService.invite(roomId, req.auth!.userId, ids as string[]);
    res.json({ invited });
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : "Failed to invite" });
  }
});

// An invited player says no (from the invite banner or the notification).
router.post("/:id/invite/decline", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }
    res.json({ ok: await roomService.declineInvite(roomId, req.auth!.userId) });
  } catch (e) {
    console.error("decline invite error:", e);
    res.status(500).json({ error: "Failed to decline" });
  }
});

// Practice against bots: makes the table and starts the game straight away.
router.post("/practice", requireAuth, createLimit, async (req, res) => {
  try {
    const b = (req.body ?? {}) as {
      username?: string;
      bots?: number;
      cards_per_player?: number;
      total_rounds?: number;
      roast_mode?: boolean;
      challenge_mode?: boolean;
      bot_level?: string;
    };
    const { room, gameState } = await roomService.createPractice({
      userId: req.auth!.userId,
      username: await seatName(req.auth!.userId, b.username),
      bots: intIn(b.bots, 1, 5, 3),
      cardsPerPlayer: intIn(b.cards_per_player, 10, 15, 10),
      totalRounds: intIn(b.total_rounds, 1, 10, 3),
      roastMode: b.roast_mode === true,
      challengeMode: b.challenge_mode !== false,
      botLevel: botLevelOf(b.bot_level),
    });
    res.status(201).json({ room: mapRoom(room), game_state: gameState ? viewFor(gameState, req.auth!.userId) : null });
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : "Failed to start practice" });
  }
});

// Rematch a finished game (:id is the finished game's room id).
router.post("/:id/rematch", requireAuth, createLimit, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }
    const username = await seatName(req.auth!.userId, (req.body as { username?: string })?.username);
    const { room, created } = await roomService.rematch(roomId, req.auth!.userId, username);
    res.status(created ? 201 : 200).json({ room: mapRoom(room), created });
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : "Failed to start a rematch" });
  }
});

router.post("/:id/join", requireAuth, joinLimit, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }

    // One join at a time per table, so two players can't take the last seat
    // (or the same seat number) at once.
    await withRoomLock(roomId, () => joinRoom(req, res, roomId));
  } catch (e) {
    console.error("join room error:", e);
    res.status(500).json({ error: "Failed to join room" });
  }
});

async function joinRoom(req: any, res: any, roomId: string) {
  const room = await Room.findById(roomId);
  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  if (room.status !== "waiting") {
    res.status(400).json({ error: "Game already started" });
    return;
  }

  const { username, password } = req.body as { username?: string; password?: string };
  // Invited players (rematch, invites) skip the password.
  const invited = (room.invitedIds ?? []).includes(req.auth!.userId);
  const alreadySeated = await RoomPlayer.exists({ roomId: room._id, clerkUserId: req.auth!.userId });
  if (room.friendsOnly && !invited && !alreadySeated && room.creatorId !== req.auth!.userId && !(await areFriends(req.auth!.userId, room.creatorId))) {
    res.status(403).json({ error: "This table is only for the host's friends. Ask them to invite you." });
    return;
  }
  if (room.password && !invited) {
    const valid = password ? await bcrypt.compare(password, room.password) : false;
    if (!valid) {
      res.status(403).json({ error: "Incorrect password" });
      return;
    }
  }

  const existing = await RoomPlayer.findOne({
    roomId: room._id,
    clerkUserId: req.auth!.userId,
  });

  if (existing) {
    const players = await RoomPlayer.find({ roomId: room._id }).sort({ seatOrder: 1 });
    res.json({ room: mapRoom(room), players: players.map((p) => mapRoomPlayer(p)) });
    return;
  }

  const seated = await RoomPlayer.find({ roomId: room._id }).select("seatOrder").lean();
  const count = seated.length;
  if (count >= 10) {
    res.status(400).json({ error: "Room is full" });
    return;
  }

  const profile = await Profile.findOne({ clerkUserId: req.auth!.userId });
  const avatarUrl = profile?.avatarUrl || "";

  const player = await RoomPlayer.create({
    roomId: room._id,
    clerkUserId: req.auth!.userId,
    username: await seatName(req.auth!.userId, username),
    avatarUrl,
    // After the highest seat, so a gap left by someone who walked out isn't doubled up.
    seatOrder: Math.max(0, ...seated.map((p) => p.seatOrder ?? 0)) + 1,
  });

  const players = await RoomPlayer.find({ roomId: room._id }).sort({ seatOrder: 1 });
  const mapped = players.map((p) => mapRoomPlayer(p));
  emitRoomPlayers(String(room._id), mapped);
  emitLobbyUpdate();

  res.json({ room: mapRoom(room), players: mapped, player: mapRoomPlayer(player) });
}

router.delete("/:id/leave", requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }

    const roomId = req.params.id as string;
    const userId = req.auth!.userId;

    // Mid-game the player keeps their seat (marked "left") and the autopilot
    // finishes it; deleting them would break turn order and hand sizes.
    const room = await Room.findById(roomId);
    if (room?.status === "playing") {
      await gameService.leaveGame(roomId, userId);
      res.json({ ok: true });
      return;
    }

    await RoomPlayer.deleteOne({ roomId, clerkUserId: userId });

    const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
    const mapped = players.map((p) => mapRoomPlayer(p));
    emitRoomPlayers(roomId, mapped);
    emitLobbyUpdate();

    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to leave room" });
  }
});

// Host only: turn roast moments on or off, before or during the game.
// Host switches challenge mode on or off. Takes effect from the next bidding.
router.post("/:id/challenge", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }
    const enabled = (req.body as { enabled?: unknown })?.enabled;
    if (typeof enabled !== "boolean") {
      res.status(400).json({ error: "enabled must be true or false" });
      return;
    }
    const room = await Room.findById(roomId);
    if (!room) {
      res.status(404).json({ error: "Room not found" });
      return;
    }
    if (room.creatorId !== req.auth!.userId) {
      res.status(403).json({ error: "Only the host can change challenge mode" });
      return;
    }
    room.challengeMode = enabled;
    await room.save();
    emitRoomUpdate(roomId, { challenge_mode: enabled });
    res.json({ room: mapRoom(room) });
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : "Failed to change challenge mode" });
  }
});

// Host: let people watch this game, or send the spectators away.
router.post("/:id/spectators", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }
    const allowed = (req.body as { allowed?: unknown })?.allowed;
    if (typeof allowed !== "boolean") {
      res.status(400).json({ error: "allowed must be true or false" });
      return;
    }
    const room = await Room.findById(roomId);
    if (!room) {
      res.status(404).json({ error: "Room not found" });
      return;
    }
    if (room.creatorId !== req.auth!.userId) {
      res.status(403).json({ error: "Only the host can change this" });
      return;
    }
    room.allowSpectators = allowed;
    await room.save();
    emitRoomUpdate(roomId, { allow_spectators: allowed });
    if (!allowed) await endWatching(roomId, "host");
    res.json({ room: mapRoom(room) });
  } catch (e) {
    console.error("spectators toggle error:", e);
    res.status(400).json({ error: "Failed to change spectators" });
  }
});

router.post("/:id/roast", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }
    const enabled = (req.body as { enabled?: unknown })?.enabled;
    if (typeof enabled !== "boolean") {
      res.status(400).json({ error: "enabled must be true or false" });
      return;
    }
    const room = await Room.findById(roomId);
    if (!room) {
      res.status(404).json({ error: "Room not found" });
      return;
    }
    if (room.creatorId !== req.auth!.userId) {
      res.status(403).json({ error: "Only the host can change roast mode" });
      return;
    }
    room.roastMode = enabled;
    await room.save();
    invalidateRoast(roomId);
    emitRoomUpdate(roomId, { roast_mode: enabled });
    res.json({ room: mapRoom(room) });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to change roast mode";
    res.status(400).json({ error: message });
  }
});

router.post("/:id/start", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }
    const gameState = await gameService.startGame(roomId, req.auth!.userId);
    emitLobbyUpdate();
    res.json({ game_state: viewFor(gameState, req.auth!.userId) });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to start game";
    res.status(400).json({ error: message });
  }
});

export default router;
