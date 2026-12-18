import { Router } from "express";
import { timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { summary } from "../services/analytics.js";
import { Report } from "../models/Report.js";
import { ClientError } from "../models/ClientError.js";

// Owner-only endpoints, guarded by the ADMIN_KEY setting (header x-admin-key).
// Without ADMIN_KEY they don't exist (404).
const router = Router();

function keyOk(given: unknown): boolean {
  if (!config.adminKey || typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(config.adminKey);
  return a.length === b.length && timingSafeEqual(a, b);
}

router.use((req, res, next) => {
  if (!config.adminKey) return void res.status(404).json({ error: "Not found" });
  if (!keyOk(req.headers["x-admin-key"])) return void res.status(401).json({ error: "Wrong admin key" });
  next();
});

/** GET /api/admin/stats?days=7 */
router.get("/stats", async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, parseInt(String(req.query.days ?? "7"), 10) || 7));
    res.json(await summary(days));
  } catch (e) {
    console.error("admin stats error:", e);
    res.status(500).json({ error: "Failed to build the stats" });
  }
});

/** GET /api/admin/errors?days=7: app crashes grouped by message, most frequent first. */
router.get("/errors", async (req, res) => {
  try {
    const days = Math.min(30, Math.max(1, parseInt(String(req.query.days ?? "7"), 10) || 7));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const groups = await ClientError.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$message",
          count: { $sum: 1 },
          fatal: { $max: "$fatal" },
          users: { $addToSet: "$userId" },
          lastSeen: { $first: "$createdAt" },
          versions: { $addToSet: "$appVersion" },
          platforms: { $addToSet: "$platform" },
          screen: { $first: "$screen" },
          stack: { $first: "$stack" },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 100 },
    ]);
    res.json(groups.map((g) => ({ message: g._id, ...g, _id: undefined, users: g.users.filter(Boolean).length })));
  } catch (e) {
    console.error("admin errors error:", e);
    res.status(500).json({ error: "Failed to load errors" });
  }
});

/** GET /api/admin/reports?status=open: the latest reports, newest first. */
router.get("/reports", async (req, res) => {
  try {
    const status = req.query.status === "done" ? "done" : "open";
    res.json(await Report.find({ status }).sort({ createdAt: -1 }).limit(200).lean());
  } catch (e) {
    console.error("admin reports error:", e);
    res.status(500).json({ error: "Failed to load reports" });
  }
});

/** POST /api/admin/reports/:id/done: mark a report handled. */
router.post("/reports/:id/done", async (req, res) => {
  try {
    await Report.updateOne({ _id: req.params.id }, { $set: { status: "done" } });
    res.json({ ok: true });
  } catch (e) {
    console.error("admin report done error:", e);
    res.status(500).json({ error: "Failed to update the report" });
  }
});

export default router;
