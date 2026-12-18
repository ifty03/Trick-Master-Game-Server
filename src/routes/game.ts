import { Router } from "express";
import mongoose from "mongoose";
import { requireAuth } from "../middleware/auth.js";
import * as gameService from "../services/gameService.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { mapRoomPlayer, viewFor } from "../lib/serialize.js";
import { GameHistory } from "../models/GameHistory.js";
import { Room } from "../models/Room.js";

const router = Router();

/** Wrap a game action: 400 with the rule's message on failure. */
function action(
  fallback: string,
  fn: (roomId: string, userId: string, body: any, params: Record<string, string>) => Promise<unknown>
) {
  return async (req: any, res: any) => {
    try {
      const roomId = req.params.roomId as string;
      if (!mongoose.isValidObjectId(roomId)) {
        res.status(400).json({ error: "Invalid room id" });
        return;
      }
      const gameState = (await fn(roomId, req.auth!.userId, req.body ?? {}, req.params)) as { hands?: Record<string, number[]> } | null;
      res.json({ game_state: gameState ? viewFor(gameState, req.auth!.userId) : null });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : fallback });
    }
  };
}

router.get("/:roomId", requireAuth, async (req, res) => {
  try {
    await sendGame(req, res);
  } catch (e) {
    console.error("get game error:", e);
    res.status(500).json({ error: "Failed to load the game" });
  }
});

/** A game is only shown to the players in it, and each sees only their own hand. */
async function sendGame(req: any, res: any) {
  if (!mongoose.isValidObjectId(req.params.roomId)) {
    res.status(400).json({ error: "Invalid room id" });
    return;
  }

  const roomId = req.params.roomId as string;
  let gameState = await gameService.getGameState(roomId);
  let players: any[] = [];
  let roastMode = false;

  if (gameState) {
    const dbPlayers = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
    if (!dbPlayers.some((p) => p.clerkUserId === req.auth!.userId)) {
      res.status(403).json({ error: "You are not at this table" });
      return;
    }
    roastMode = !!(await Room.findById(roomId).select("roastMode").lean())?.roastMode;
    players = dbPlayers.map((p) => mapRoomPlayer(p));

    // Fetching the game counts as being back at the table (rejoin).
    const userId = req.auth!.userId;
    const me = dbPlayers.find((p) => p.clerkUserId === userId);
    if (me && (me.status === "away" || me.status === "autopilot")) {
      gameService.setPlayerOnline(roomId, userId).catch(() => {});
    }
  } else {
    // If no active game state is found, see if the game has completed and has been archived
    const history = await GameHistory.findOne({ roomId });
    if (history && !history.players.some((p: { clerkUserId: string }) => p.clerkUserId === req.auth!.userId)) {
      res.status(403).json({ error: "You were not in this game" });
      return;
    }
    if (history) {
      roastMode = !!history.roastMode;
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
        nicknames: {},
        roast_stats: history.roastStats ?? {},
      } as any;
    } else {
      res.status(404).json({ error: "Game not found" });
      return;
    }
  }

  res.json({
    game_state: gameState ? viewFor(gameState, req.auth!.userId) : gameState,
    players,
    roast_mode: roastMode,
  });
}

// Challenge mode: throw a challenge, answer one, or say you're done.
router.post(
  "/:roomId/challenge",
  requireAuth,
  action("Failed to throw the challenge", (roomId, userId, body) => {
    if (typeof body.target_id !== "string") throw new Error("target_id is required");
    return gameService.throwChallenge(roomId, userId, body.target_id);
  })
);

router.post(
  "/:roomId/challenge/respond",
  requireAuth,
  action("Failed to answer the challenge", (roomId, userId, body) => {
    if (typeof body.accept !== "boolean") throw new Error("accept must be true or false");
    return gameService.answerChallenge(roomId, userId, body.accept);
  })
);

router.post(
  "/:roomId/challenge/done",
  requireAuth,
  action("Failed to skip challenges", (roomId, userId) => gameService.challengeDone(roomId, userId))
);

router.post(
  "/:roomId/shuffle-deal",
  requireAuth,
  action("Failed to shuffle and deal", (roomId, userId) => gameService.shuffleAndDeal(roomId, userId))
);

router.post(
  "/:roomId/bid",
  requireAuth,
  action("Failed to submit bid", (roomId, userId, body) => {
    if (body.bid === undefined) throw new Error("bid is required");
    return gameService.submitBid(roomId, userId, body.bid);
  })
);

router.post(
  "/:roomId/play",
  requireAuth,
  action("Failed to play card", (roomId, userId, body) => {
    if (body.card === undefined) throw new Error("card is required");
    return gameService.playCard(roomId, userId, body.card);
  })
);

// Any player can mark themselves ready on the round results; the next round
// starts when every connected player is ready (or after the scoring deadline).
router.post(
  "/:roomId/next-round",
  requireAuth,
  action("Failed to start next round", (roomId, userId) => gameService.markReady(roomId, userId))
);
router.post(
  "/:roomId/ready",
  requireAuth,
  action("Failed to mark ready", (roomId, userId) => gameService.markReady(roomId, userId))
);

// --- Host table controls ---------------------------------------------------

router.post(
  "/:roomId/players/:userId/autopilot",
  requireAuth,
  action("Failed to switch to autopilot", (roomId, hostId, _b, params) =>
    gameService.hostSetAutopilot(roomId, hostId, params.userId)
  )
);

router.post(
  "/:roomId/players/:userId/kick",
  requireAuth,
  action("Failed to remove player", (roomId, hostId, _b, params) =>
    gameService.hostKick(roomId, hostId, params.userId)
  )
);

router.post(
  "/:roomId/end",
  requireAuth,
  action("Failed to end game", (roomId, hostId) => gameService.hostEndGame(roomId, hostId))
);

export default router;
