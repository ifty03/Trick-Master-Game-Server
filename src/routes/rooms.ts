import { Router } from "express";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { GameState } from "../models/GameState.js";
import { Profile } from "../models/Profile.js";
import { requireAuth } from "../middleware/auth.js";
import { mapRoom, mapRoomPlayer } from "../lib/serialize.js";
import { emitLobbyUpdate, emitRoomPlayers, emitRoomUpdate } from "../socket/index.js";
import * as gameService from "../services/gameService.js";
import { invalidateRoast } from "../services/roastService.js";
import * as roomService from "../services/roomService.js";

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
      const activeRooms = await Room.find({ _id: { $in: roomIds }, status: "playing" });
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
    const rooms = await Room.find({ status })
      .sort({ createdAt: -1 })
      .limit(20);
    res.json(rooms.map((r) => mapRoom(r)));
  } catch (e) {
    console.error("list rooms error:", e);
    res.status(500).json({ error: "Failed to list rooms" });
  }
});

router.get("/search/:shortId", requireAuth, async (req, res) => {
  const shortIdStr = (req.params.shortId as string).toUpperCase();
  const room = await Room.findOne({ shortId: shortIdStr });
  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }
  res.json(mapRoom(room));
});

router.post("/", requireAuth, async (req, res) => {
  try {
    const { name, cards_per_player, total_rounds, password, roast_mode, challenge_mode } = req.body as {
      name?: string;
      cards_per_player?: number;
      total_rounds?: number;
      password?: string | null;
      roast_mode?: boolean;
      challenge_mode?: boolean;
    };

    if (!name?.trim()) {
      res.status(400).json({ error: "Room name is required" });
      return;
    }

    const cardsPerPlayer = Math.min(15, Math.max(10, cards_per_player ?? 10));
    const totalRounds = Math.max(1, total_rounds ?? 3);

    const { room, player } = await roomService.createRoom({
      name: name.trim(),
      creatorId: req.auth!.userId,
      username: (req.body as { username?: string }).username?.trim() || "Player",
      cardsPerPlayer,
      totalRounds,
      passwordHash: password?.trim() ? await bcrypt.hash(password.trim(), 10) : null,
      // Roast moments are for friends: on by default only for private tables.
      roastMode: typeof roast_mode === "boolean" ? roast_mode : !!password?.trim(),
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
  const gameState = await GameState.findOne({ roomId: room._id });

  res.json({
    room: mapRoom(room),
    players: players.map((p) => mapRoomPlayer(p)),
    game_state: gameState ? (await gameService.getGameState(String(room._id))) : null,
  });
});

// Invite players (from your recent players) to this waiting table.
router.post("/:id/invite", requireAuth, async (req, res) => {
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

// Practice against bots: makes the table and starts the game straight away.
router.post("/practice", requireAuth, async (req, res) => {
  try {
    const b = (req.body ?? {}) as {
      username?: string;
      bots?: number;
      cards_per_player?: number;
      total_rounds?: number;
      roast_mode?: boolean;
      challenge_mode?: boolean;
    };
    const { room, gameState } = await roomService.createPractice({
      userId: req.auth!.userId,
      username: b.username?.trim() || "Player",
      bots: Number.isFinite(b.bots) ? Number(b.bots) : 3,
      cardsPerPlayer: Math.min(15, Math.max(10, b.cards_per_player ?? 10)),
      totalRounds: Math.min(10, Math.max(1, b.total_rounds ?? 3)),
      roastMode: b.roast_mode !== false,
      challengeMode: b.challenge_mode !== false,
    });
    res.status(201).json({ room: mapRoom(room), game_state: gameState });
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : "Failed to start practice" });
  }
});

// Rematch a finished game (:id is the finished game's room id).
router.post("/:id/rematch", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }
    const username = (req.body as { username?: string })?.username?.trim() || "Player";
    const { room, created } = await roomService.rematch(roomId, req.auth!.userId, username);
    res.status(created ? 201 : 200).json({ room: mapRoom(room), created });
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : "Failed to start a rematch" });
  }
});

router.post("/:id/join", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.id as string;
    if (!mongoose.isValidObjectId(roomId)) {
      res.status(400).json({ error: "Invalid room id" });
      return;
    }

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

    const count = await RoomPlayer.countDocuments({ roomId: room._id });
    if (count >= 10) {
      res.status(400).json({ error: "Room is full" });
      return;
    }

    const profile = await Profile.findOne({ clerkUserId: req.auth!.userId });
    const avatarUrl = profile?.avatarUrl || "";

    const player = await RoomPlayer.create({
      roomId: room._id,
      clerkUserId: req.auth!.userId,
      username: username?.trim() || "Player",
      avatarUrl,
      seatOrder: count + 1,
    });

    const players = await RoomPlayer.find({ roomId: room._id }).sort({ seatOrder: 1 });
    const mapped = players.map((p) => mapRoomPlayer(p));
    emitRoomPlayers(String(room._id), mapped);
    emitLobbyUpdate();

    res.json({ room: mapRoom(room), players: mapped, player: mapRoomPlayer(player) });
  } catch (e) {
    console.error("join room error:", e);
    res.status(500).json({ error: "Failed to join room" });
  }
});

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
    const gameState = await gameService.startGame(roomId, req.auth!.userId);
    emitLobbyUpdate();
    res.json({ game_state: gameState });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to start game";
    res.status(400).json({ error: message });
  }
});

export default router;
