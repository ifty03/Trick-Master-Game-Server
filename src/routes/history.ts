import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { GameHistory } from "../models/GameHistory.js";
import { mapGameHistory } from "../lib/serialize.js";

const router = Router();

router.get("/", requireAuth, async (req, res) => {
  try {
    const userId = req.auth!.userId;
    // Find all games where the current user was a participant
    const histories = await GameHistory.find({ "players.clerkUserId": userId })
      .sort({ completedAt: -1 })
      .limit(50);
    
    res.json(histories.map((h) => mapGameHistory(h)));
  } catch (err) {
    console.error("[HistoryRoute] Fetch history error:", err);
    res.status(500).json({ error: "Failed to fetch game history" });
  }
});

export default router;
