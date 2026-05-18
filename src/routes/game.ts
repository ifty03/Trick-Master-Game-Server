import { Router } from "express";
import mongoose from "mongoose";
import { requireAuth } from "../middleware/auth.js";
import * as gameService from "../services/gameService.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { mapRoomPlayer } from "../lib/serialize.js";

const router = Router();

router.get("/:roomId", requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.roomId)) {
    res.status(400).json({ error: "Invalid room id" });
    return;
  }

  const roomId = req.params.roomId as string;
  const gameState = await gameService.getGameState(roomId);
  const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });

  res.json({
    game_state: gameState,
    players: players.map((p) => mapRoomPlayer(p)),
  });
});

router.post("/:roomId/shuffle-deal", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.roomId as string;
    const gameState = await gameService.shuffleAndDeal(roomId, req.auth!.userId);
    res.json({ game_state: gameState });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to shuffle and deal";
    res.status(400).json({ error: message });
  }
});

router.post("/:roomId/bid", requireAuth, async (req, res) => {
  try {
    const { bid } = req.body as { bid?: number };
    if (bid === undefined) {
      res.status(400).json({ error: "bid is required" });
      return;
    }
    const roomId = req.params.roomId as string;
    const gameState = await gameService.submitBid(roomId, req.auth!.userId, bid);
    res.json({ game_state: gameState });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to submit bid";
    res.status(400).json({ error: message });
  }
});

router.post("/:roomId/play", requireAuth, async (req, res) => {
  try {
    const { card } = req.body as { card?: number };
    if (card === undefined) {
      res.status(400).json({ error: "card is required" });
      return;
    }
    const roomId = req.params.roomId as string;
    const gameState = await gameService.playCard(roomId, req.auth!.userId, card);
    res.json({ game_state: gameState });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to play card";
    res.status(400).json({ error: message });
  }
});

router.post("/:roomId/next-round", requireAuth, async (req, res) => {
  try {
    const roomId = req.params.roomId as string;
    const gameState = await gameService.continueToNextRound(roomId, req.auth!.userId);
    res.json({ game_state: gameState });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to start next round";
    res.status(400).json({ error: message });
  }
});

export default router;
