import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../lib/rateLimit.js";
import { report } from "../services/safetyService.js";

// Players report a name, a table or someone's behaviour (POST /api/reports).
const router = Router();
const reportLimit = rateLimit("report", 10, 60 * 60_000);

router.post("/", requireAuth, reportLimit, async (req, res) => {
  try {
    const b = (req.body ?? {}) as { target_user_id?: unknown; room_id?: unknown; reason?: unknown; note?: unknown };
    await report(req.auth!.userId, { targetUserId: b.target_user_id, roomId: b.room_id, reason: b.reason, note: b.note });
    res.status(201).json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : "Failed to send the report" });
  }
});

export default router;
