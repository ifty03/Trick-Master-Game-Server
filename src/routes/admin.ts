import { Router } from "express";
import { timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { summary } from "../services/analytics.js";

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
  const days = Math.min(365, Math.max(1, parseInt(String(req.query.days ?? "7"), 10) || 7));
  res.json(await summary(days));
});

export default router;
