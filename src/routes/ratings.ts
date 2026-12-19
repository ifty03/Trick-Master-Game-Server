import { Router } from "express";
import mongoose from "mongoose";
import { requireAuth } from "../middleware/auth.js";
import * as ratings from "../services/ratingService.js";

const router = Router();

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

export default router;
