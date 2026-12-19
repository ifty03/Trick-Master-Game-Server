import { Router } from "express";
import mongoose from "mongoose";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../lib/rateLimit.js";
import * as ratings from "../services/ratingService.js";
import { Profile } from "../models/Profile.js";
import { board, BoardError, CATEGORIES, clearBoardCache, SCOPES, type Category, type Scope } from "../services/boardService.js";

const router = Router();
// Changing visibility empties the leaderboard cache: not something to do in a loop.
const visibilityLimit = rateLimit("rank-visibility", 10, 10 * 60_000);
const boardLimit = rateLimit("boards", 60, 60_000);

// Your Crown Rating, tier, place and recent changes.
router.get("/me", requireAuth, async (req, res) => {
  try {
    res.json(await ratings.mine(req.auth!.userId));
  } catch (e) {
    console.error("rating error:", e);
    res.status(500).json({ error: "Failed to load your rating" });
  }
});

// You and your friends, best first.
router.get("/friends", requireAuth, async (req, res) => {
  try {
    res.json(await ratings.friendsBoard(req.auth!.userId));
  } catch (e) {
    console.error("friends ratings error:", e);
    res.status(500).json({ error: "Failed to load the rankings" });
  }
});

// How one finished game changed each player's rating (players of that game only).
router.get("/game/:roomId", requireAuth, async (req, res) => {
  try {
    const id = String(req.params.roomId);
    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json({ error: "Invalid game id" });
      return;
    }
    res.json(await ratings.gameChanges(id, req.auth!.userId));
  } catch (e) {
    console.error("game ratings error:", e);
    res.status(500).json({ error: "Failed to load rating changes" });
  }
});

// A leaderboard: ?scope=friends|week|all&category=crown|bids|streak|duels|chicken
router.get("/board", requireAuth, boardLimit, async (req, res) => {
  try {
    const scope = String(req.query.scope ?? "friends") as Scope;
    const category = String(req.query.category ?? "crown") as Category;
    if (!SCOPES.includes(scope) || !CATEGORIES.includes(category)) {
      res.status(400).json({ error: "Unknown board" });
      return;
    }
    res.json(await board(req.auth!.userId, scope, category));
  } catch (e) {
    if (e instanceof BoardError) {
      res.status(400).json({ error: e.message });
      return;
    }
    console.error("board error:", e);
    res.status(500).json({ error: "Failed to load the leaderboard" });
  }
});

// Stay off (or come back to) the public boards: { hidden: boolean }.
router.post("/visibility", requireAuth, visibilityLimit, async (req, res) => {
  try {
    const hidden = (req.body as { hidden?: unknown })?.hidden === true;
    await Profile.updateOne({ clerkUserId: req.auth!.userId }, { $set: { hideFromRankings: hidden } });
    clearBoardCache();
    res.json({ hidden });
  } catch (e) {
    console.error("visibility error:", e);
    res.status(500).json({ error: "Failed to save" });
  }
});

export default router;
