import { Router } from "express";
import mongoose from "mongoose";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { GameState } from "../models/GameState.js";
import { Profile } from "../models/Profile.js";
import { requireAuth } from "../middleware/auth.js";
import { generateShortId } from "../lib/gameLogic.js";
import { mapRoom, mapRoomPlayer } from "../lib/serialize.js";
import { emitLobbyUpdate, emitRoomPlayers, emitRoomUpdate } from "../socket/index.js";
import * as gameService from "../services/gameService.js";

const router = Router();

router.get("/", requireAuth, async (req, res) => {
  try {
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
    const { name, cards_per_player, total_rounds, password } = req.body as {
      name?: string;
      cards_per_player?: number;
      total_rounds?: number;
      password?: string | null;
    };

    if (!name?.trim()) {
      res.status(400).json({ error: "Room name is required" });
      return;
    }

    const cardsPerPlayer = Math.min(15, Math.max(10, cards_per_player ?? 10));
    const totalRounds = Math.max(1, total_rounds ?? 3);

    let shortId = generateShortId();
    for (let attempt = 0; attempt < 5; attempt++) {
      const exists = await Room.findOne({ shortId });
      if (!exists) break;
      shortId = generateShortId();
    }

    const room = await Room.create({
      name: name.trim(),
      creatorId: req.auth!.userId,
      status: "waiting",
      cardsPerPlayer,
      totalRounds,
      currentRound: 0,
      password: password?.trim() || null,
      shortId,
    });

    const username =
      (req.body as { username?: string }).username?.trim() || "Player";

    const profile = await Profile.findOne({ clerkUserId: req.auth!.userId });
    const avatarUrl = profile?.avatarUrl || "";

    const player = await RoomPlayer.create({
      roomId: room._id,
      clerkUserId: req.auth!.userId,
      username,
      avatarUrl,
      seatOrder: 1,
    });

    emitLobbyUpdate();

    // Auto-delete room if not started in 10 minutes
    setTimeout(async () => {
      try {
        const currentRoom = await Room.findById(room._id);
        if (currentRoom && currentRoom.status === "waiting") {
          await Room.deleteOne({ _id: room._id });
          await RoomPlayer.deleteMany({ roomId: room._id });
          emitRoomUpdate(String(room._id), { status: "deleted" });
          emitLobbyUpdate();
          console.log(`[AutoDelete] Room ${room._id} deleted due to inactivity.`);
        }
      } catch (err) {
        console.error(`[AutoDelete] Error deleting room ${room._id}:`, err);
      }
    }, 600000);

    res.status(201).json({
      room: mapRoom(room),
      player: mapRoomPlayer(player),
    });
  } catch (e) {
    console.error("create room error:", e);
    res.status(500).json({ error: "Failed to create room" });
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
    if (room.password && room.password !== password) {
      res.status(403).json({ error: "Incorrect password" });
      return;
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

    await RoomPlayer.deleteOne({
      roomId: req.params.id,
      clerkUserId: req.auth!.userId,
    });

    const roomId = req.params.id as string;
    const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
    const mapped = players.map((p) => mapRoomPlayer(p));
    emitRoomPlayers(roomId, mapped);
    emitLobbyUpdate();

    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to leave room" });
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
