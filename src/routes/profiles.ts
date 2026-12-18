import { Router } from "express";
import { Profile } from "../models/Profile.js";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { requireAuth } from "../middleware/auth.js";
import { mapProfile, mapRoomPlayer } from "../lib/serialize.js";
import { emitLobbyUpdate, emitRoomPlayers } from "../socket/index.js";
import { recentPlayers } from "../services/roomService.js";
import { playerStats } from "../services/statsService.js";
import { isExpoPushToken } from "../services/pushService.js";
import * as gameService from "../services/gameService.js";

const router = Router();

router.post("/sync", requireAuth, async (req, res) => {
  try {
    const { username, email, avatarUrl } = req.body as { username?: string; email?: string; avatarUrl?: string };
    if (!username?.trim()) {
      res.status(400).json({ error: "username is required" });
      return;
    }

    const existing = await Profile.findOne({
      username: new RegExp(`^${username.trim()}$`, "i"),
      clerkUserId: { $ne: req.auth!.userId },
    });
    if (existing) {
      res.status(400).json({ error: "Username is already taken" });
      return;
    }

    const profile = await Profile.findOneAndUpdate(
      { clerkUserId: req.auth!.userId },
      { 
        clerkUserId: req.auth!.userId, 
        username: username.trim(),
        email: email?.trim() || "",
        avatarUrl: avatarUrl?.trim() || "",
      },
      { upsert: true, new: true }
    );

    res.json(mapProfile(profile));
  } catch (e) {
    console.error("profile sync error:", e);
    res.status(500).json({ error: "Failed to sync profile" });
  }
});

// People you've played with lately (for invites).
router.get("/stats", requireAuth, async (req, res) => {
  try {
    res.json(await playerStats(req.auth!.userId));
  } catch (e) {
    console.error("stats error:", e);
    res.status(500).json({ error: "Failed to load your stats" });
  }
});

router.get("/recent", requireAuth, async (req, res) => {
  try {
    res.json(await recentPlayers(req.auth!.userId));
  } catch (e) {
    console.error("recent players error:", e);
    res.status(500).json({ error: "Failed to load recent players" });
  }
});

// Save this phone's push token (or remove it, e.g. on sign-out).
router.post("/push-token", requireAuth, async (req, res) => {
  const token = (req.body as { token?: unknown })?.token;
  if (!isExpoPushToken(token)) {
    res.status(400).json({ error: "Invalid push token" });
    return;
  }
  // A phone belongs to one account at a time.
  await Profile.updateMany({ clerkUserId: { $ne: req.auth!.userId } }, { $pull: { pushTokens: token } });
  const r = await Profile.updateOne({ clerkUserId: req.auth!.userId }, { $addToSet: { pushTokens: token } });
  if (!r.matchedCount) {
    res.status(404).json({ error: "Profile not found" });
    return;
  }
  res.json({ ok: true });
});

router.delete("/push-token", requireAuth, async (req, res) => {
  const token = (req.body as { token?: unknown })?.token;
  if (!isExpoPushToken(token)) {
    res.status(400).json({ error: "Invalid push token" });
    return;
  }
  await Profile.updateOne({ clerkUserId: req.auth!.userId }, { $pull: { pushTokens: token } });
  res.json({ ok: true });
});

router.get("/me", requireAuth, async (req, res) => {
  const profile = await Profile.findOne({ clerkUserId: req.auth!.userId });
  if (!profile) {
    res.status(404).json({ error: "Profile not found" });
    return;
  }
  res.json(mapProfile(profile));
});

// Delete the user's server-side data. The Clerk auth account is deleted on the
// client. Past game history is left intact (shared match records).
router.delete("/me", requireAuth, async (req, res) => {
  try {
    const userId = req.auth!.userId;
    const myPlayers = await RoomPlayer.find({ clerkUserId: userId });

    for (const p of myPlayers) {
      const roomId = String(p.roomId);
      const room = await Room.findById(roomId);
      if (room?.status === "playing") {
        // Leave active games cleanly: the autopilot finishes their seat
        await gameService.leaveGame(roomId, userId);
      } else {
        await RoomPlayer.deleteOne({ _id: p._id });
        const players = await RoomPlayer.find({ roomId }).sort({ seatOrder: 1 });
        emitRoomPlayers(roomId, players.map((rp) => mapRoomPlayer(rp)));
      }
    }

    await Profile.deleteOne({ clerkUserId: userId });
    emitLobbyUpdate();

    res.json({ ok: true });
  } catch (e) {
    console.error("delete account error:", e);
    res.status(500).json({ error: "Failed to delete account data" });
  }
});

export default router;
