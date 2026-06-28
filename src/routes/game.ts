import { Router } from "express";
import mongoose from "mongoose";
import { requireAuth } from "../middleware/auth.js";
import * as gameService from "../services/gameService.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { GameState } from "../models/GameState.js";
import { mapGameState, mapRoomPlayer } from "../lib/serialize.js";
import { GameHistory } from "../models/GameHistory.js";
import { cancelPlayerRemoval } from "../lib/disconnectTimeouts.js";
import { emitGameState } from "../socket/index.js";

const router = Router();

router.get("/:roomId", requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.roomId)) {
    res.status(400).json({ error: "Invalid room id" });
    return;
  }

  const roomId = req.params.roomId as string;
  let gameState = await gameService.getGameState(roomId);
  let players: any[] = [];

  if (gameState) {
    const dbPlayers = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
    players = dbPlayers.map((p) => mapRoomPlayer(p));

    // When a player who was flagged as disconnected fetches their game state,
    // treat it as a rejoin: clear the waiting flag and cancel the removal timer.
    const userId = req.auth!.userId;
    const gs = await GameState.findOne({ roomId });
    if (gs) {
      if (gs.waitingForPlayer?.clerkUserId === userId) {
        cancelPlayerRemoval(roomId, userId);
        RoomPlayer.findOneAndUpdate(
          { roomId, clerkUserId: userId },
          { $set: { disconnectedAt: null } }
        ).then(async () => {
          const freshGs = await GameState.findOne({ roomId });
          if (freshGs) {
            freshGs.waitingForPlayer = null;
            await freshGs.save();
            emitGameState(roomId, mapGameState(freshGs));
          }
        }).catch(() => {});
      }
    }
  } else {
    // If no active game state is found, see if the game has completed and has been archived
    const history = await GameHistory.findOne({ roomId });
    if (history) {
      // Reconstruct a mock completed game state and player list to satisfy final standings/leaderboard page
      players = history.players.map((p) => ({
        id: p.clerkUserId,
        room_id: roomId,
        clerk_user_id: p.clerkUserId,
        username: p.username,
        seat_order: p.rank,
        joined_at: history.completedAt.toISOString(),
      }));

      const scores: Record<string, number> = {};
      const bids: Record<string, number> = {};
      const tricksCollected: Record<string, number> = {};
      
      history.players.forEach((p) => {
        scores[p.clerkUserId] = p.finalScore;
        const lastRound = history.rounds[history.rounds.length - 1];
        if (lastRound) {
          const pr = lastRound.playerResults.find((r) => r.clerkUserId === p.clerkUserId);
          if (pr) {
            bids[p.clerkUserId] = pr.bid;
            tricksCollected[p.clerkUserId] = pr.collected;
          }
        }
      });

      gameState = {
        id: String(history._id),
        room_id: roomId,
        current_round: history.totalRounds,
        dealer_seat: 1,
        current_turn_seat: 1,
        phase: "finished",
        hands: {},
        bids,
        bids_revealed: true,
        tricks_collected: tricksCollected,
        current_trick: [],
        scores,
        updated_at: history.completedAt.toISOString(),
      } as any;
    } else {
      res.status(404).json({ error: "Game not found" });
      return;
    }
  }

  res.json({
    game_state: gameState,
    players,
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
