import { Router } from "express";
import { ClientError } from "../models/ClientError.js";
import { rateLimit } from "../lib/rateLimit.js";
import { userIdFromToken } from "../lib/verifyToken.js";

// POST /api/client-errors: the app reports a crash. Works signed in or out (a
// crash can happen on the sign-in screen); the user is noted when known.
const router = Router();
const limit = rateLimit("client-errors", 20, 60_000);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

router.post("/", limit, async (req, res) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const message = str(b.message, 500);
    if (!message) {
      res.status(400).json({ error: "message is required" });
      return;
    }
    const header = req.headers.authorization;
    const userId = header?.startsWith("Bearer ") ? await userIdFromToken(header.slice(7)) : null;
    await ClientError.create({
      message,
      stack: str(b.stack, 4000),
      kind: str(b.kind, 20) || "global",
      fatal: b.fatal === true,
      platform: str(b.platform, 20),
      appVersion: str(b.app_version, 20),
      screen: str(b.screen, 200),
      userId,
    });
    res.status(201).json({ ok: true });
  } catch (e) {
    console.error("client error report failed:", e);
    res.status(500).json({ error: "Failed to save the report" });
  }
});

export default router;
