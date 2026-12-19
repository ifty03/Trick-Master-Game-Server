import { Router, type Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../lib/rateLimit.js";
import * as friends from "../services/friendService.js";

const router = Router();
const searchLimit = rateLimit("friend-search", 60, 60_000);
const sendLimit = rateLimit("friend-send", 20, 60_000);

function fail(res: Response, e: unknown, what: string) {
  if (e instanceof friends.FriendError) {
    res.status(e.status).json({ error: e.message });
    return;
  }
  console.error(`${what} error:`, e);
  res.status(500).json({ error: `Failed to ${what}` });
}

// Your friend code, friends (with what they're doing) and requests both ways.
router.get("/", requireAuth, async (req, res) => {
  try {
    res.json(await friends.list(req.auth!.userId));
  } catch (e) {
    fail(res, e, "load your friends");
  }
});

// Number of requests waiting for you, for the badge.
router.get("/requests/count", requireAuth, async (req, res) => {
  try {
    res.json({ count: await friends.incomingCount(req.auth!.userId) });
  } catch (e) {
    fail(res, e, "count requests");
  }
});

router.get("/search", requireAuth, searchLimit, async (req, res) => {
  try {
    res.json(await friends.search(req.auth!.userId, req.query.q));
  } catch (e) {
    fail(res, e, "search");
  }
});

// A player's card from a share link (trickmaster://friend/CODE).
router.get("/code/:code", requireAuth, searchLimit, async (req, res) => {
  try {
    res.json(await friends.byCode(req.auth!.userId, String(req.params.code)));
  } catch (e) {
    fail(res, e, "find that player");
  }
});

// How you're related to some players (e.g. the people in a finished game).
router.post("/relations", requireAuth, async (req, res) => {
  try {
    const ids = (req.body as { user_ids?: unknown })?.user_ids;
    const list = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string").slice(0, 50) : [];
    res.json(Object.fromEntries(await friends.relations(req.auth!.userId, list)));
  } catch (e) {
    fail(res, e, "load friends");
  }
});

// Send a request: { user_id } or { code } or { username }.
router.post("/requests", requireAuth, sendLimit, async (req, res) => {
  try {
    res.json(await friends.sendRequest(req.auth!.userId, (req.body ?? {}) as Record<string, unknown>));
  } catch (e) {
    fail(res, e, "send the request");
  }
});

router.post("/requests/:id/accept", requireAuth, async (req, res) => {
  try {
    res.json(await friends.accept(req.auth!.userId, String(req.params.id)));
  } catch (e) {
    fail(res, e, "accept");
  }
});

router.post("/requests/:id/decline", requireAuth, async (req, res) => {
  try {
    await friends.decline(req.auth!.userId, String(req.params.id));
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, "decline");
  }
});

// Take back a request you sent.
router.delete("/requests/:id", requireAuth, async (req, res) => {
  try {
    await friends.cancel(req.auth!.userId, String(req.params.id));
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, "cancel");
  }
});

// Unfriend.
router.delete("/:userId", requireAuth, async (req, res) => {
  try {
    await friends.remove(req.auth!.userId, String(req.params.userId));
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, "remove friend");
  }
});

export default router;
