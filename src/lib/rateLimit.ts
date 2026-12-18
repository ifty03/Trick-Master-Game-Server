// Simple per-user (or per-address) request limits, kept in memory. One server
// instance is enough for this game; with several, move the counts to a shared store.
import type { NextFunction, Request, Response } from "express";

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Allow `max` requests per `windowMs` for each signed-in user (or IP address
 * before sign-in). Over the limit the request gets 429 "Too many requests".
 */
export function rateLimit(name: string, max: number, windowMs: number) {
  const buckets = new Map<string, Bucket>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  }, windowMs).unref();

  return (req: Request, res: Response, next: NextFunction) => {
    // Tests make many requests as one user; limits are tested on their own.
    if (process.env.NODE_ENV === "test" && !name.startsWith("test")) return next();
    const who = req.auth?.userId ?? req.ip ?? "unknown";
    const now = Date.now();
    let b = buckets.get(who);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(who, b);
    }
    b.count += 1;
    if (b.count > max) {
      res.setHeader("Retry-After", String(Math.ceil((b.resetAt - now) / 1000)));
      res.status(429).json({ error: "Too many requests. Please wait a moment and try again." });
      return;
    }
    next();
  };
}
