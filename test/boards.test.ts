// Leaderboards: friends / this week / all players, each category, the weekly
// reset, the public-board opt-out, and your own row when you're off the list.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    const userId = req.headers["x-test-user"];
    if (!userId) return res.status(401).json({ error: "Missing authorization token" });
    req.auth = { userId };
    next();
  },
}));

const { default: app } = await import("../src/app.js");
const { Profile } = await import("../src/models/Profile.js");
const { Rating } = await import("../src/models/Rating.js");
const { RatingEvent } = await import("../src/models/RatingEvent.js");
const { GameHistory } = await import("../src/models/GameHistory.js");
const { Friendship } = await import("../src/models/Friendship.js");
const { weekStart, clearBoardCache } = await import("../src/services/boardService.js");

let mongo: MongoMemoryServer;
let server: http.Server;
let base: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([Rating.syncIndexes(), RatingEvent.syncIndexes(), Friendship.syncIndexes(), GameHistory.syncIndexes()]);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  clearBoardCache();
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  for (const u of ["u1", "u2", "u3", "u4"]) await Profile.create({ clerkUserId: u, username: `P${u.slice(1)}` });
  await Friendship.create({ a: "u1", b: "u2", requesterId: "u1", status: "accepted" });
});

async function get(user: string, path: string) {
  const res = await fetch(base + path, { headers: { "x-test-user": user } });
  return { status: res.status, body: (await res.json()) as any };
}
async function post(user: string, path: string, body: unknown) {
  const res = await fetch(base + path, { method: "POST", headers: { "x-test-user": user, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const ids = (b: any) => b.rows.map((r: any) => r.clerk_user_id);

type R = { id: string; bid: number; got: number; duels?: { won: boolean; role?: string; delta?: number }[] };
/** A finished game with these rounds (each round: the players' bids and results). */
async function game(rounds: R[][], opts: { at?: Date; chickens?: Record<string, number> } = {}) {
  const players = [...new Set(rounds.flat().map((r) => r.id))];
  await GameHistory.create({
    roomId: new mongoose.Types.ObjectId(),
    roomName: "T",
    creatorId: players[0],
    cardsPerPlayer: 10,
    totalRounds: rounds.length,
    players: players.map((id, i) => ({ clerkUserId: id, username: id, finalScore: 0, rank: i + 1 })),
    rounds: rounds.map((rs, i) => ({
      roundNumber: i + 1,
      playerResults: rs.map((r) => ({ clerkUserId: r.id, username: r.id, bid: r.bid, collected: r.got, pointsEarned: 0, ...(r.duels ? { duels: r.duels.map((d) => ({ role: "challenger", delta: 25, ...d })) } : {}) })),
    })),
    roastStats: Object.fromEntries(Object.entries(opts.chickens ?? {}).map(([id, n]) => [id, { chicken: n }])),
    completedAt: opts.at ?? new Date(),
  });
}

describe("week start", () => {
  it("is Monday 00:00 in Bangladesh (UTC+6)", () => {
    // Monday 02:00 in Dhaka (Sunday 20:00 UTC): this Monday.
    expect(weekStart(Date.parse("2026-12-20T20:00:00Z")).toISOString()).toBe("2026-12-20T18:00:00.000Z");
    // Sunday 23:00 in Dhaka: the Monday before.
    expect(weekStart(Date.parse("2026-12-20T17:00:00Z")).toISOString()).toBe("2026-12-13T18:00:00.000Z");
  });
});

describe("crown boards", () => {
  beforeEach(async () => {
    await Rating.insertMany([
      { clerkUserId: "u1", rating: 1100, games: 8, peak: 1100 },
      { clerkUserId: "u2", rating: 1300, games: 2, peak: 1300 }, // provisional
      { clerkUserId: "u3", rating: 1500, games: 9, peak: 1500 },
      { clerkUserId: "u4", rating: 900, games: 9, peak: 1000 },
    ]);
  });

  it("friends: you and your friends, provisional included", async () => {
    const b = (await get("u1", "/api/ratings/board?scope=friends&category=crown")).body;
    expect(ids(b)).toEqual(["u2", "u1"]);
    expect(b.rows[0]).toMatchObject({ place: 1, value: 1300, tier: "subahdar", provisional: true });
    expect(b.rows[1].me).toBe(true);
  });

  it("all players: settled players only, and the hidden stay off it", async () => {
    expect(ids((await get("u1", "/api/ratings/board?scope=all&category=crown")).body)).toEqual(["u3", "u1", "u4"]);
    expect((await post("u3", "/api/ratings/visibility", { hidden: true })).body).toEqual({ hidden: true });
    const b = (await get("u1", "/api/ratings/board?scope=all&category=crown")).body;
    expect(ids(b)).toEqual(["u1", "u4"]);
    expect(b.rows[0].place).toBe(1);
    const own = (await get("u3", "/api/ratings/board?scope=all&category=crown")).body;
    expect(own.hidden).toBe(true);
    expect((await get("u3", "/api/ratings/me")).body.hidden).toBe(true);
    // Friends still see a hidden player.
    await Friendship.create({ a: "u1", b: "u3", requesterId: "u1", status: "accepted" });
    expect(ids((await get("u1", "/api/ratings/board?scope=friends&category=crown")).body)).toContain("u3");
  });

  it("this week: rating gained since Monday", async () => {
    const monday = weekStart();
    await RatingEvent.insertMany([
      { gameId: "g1", clerkUserId: "u4", before: 880, after: 900, delta: 20, rank: 1, at: new Date(monday.getTime() + 1000) },
      { gameId: "g1", clerkUserId: "u1", before: 1110, after: 1100, delta: -10, rank: 2, at: new Date(monday.getTime() + 1000) },
      { gameId: "g0", clerkUserId: "u3", before: 1400, after: 1500, delta: 100, rank: 1, at: new Date(monday.getTime() - 1000) },
    ]);
    const b = (await get("u2", "/api/ratings/board?scope=week&category=crown")).body;
    expect(b.rows.map((r: any) => [r.clerk_user_id, r.value, r.detail])).toEqual([
      ["u4", 20, 1],
      ["u1", -10, 1],
    ]);
    expect(b.since).toBe(monday.toISOString());
  });

  it("shows your own row when you're below the top 50", async () => {
    await Rating.insertMany(Array.from({ length: 55 }, (_, i) => ({ clerkUserId: `x${i}`, rating: 2000 - i, games: 9, peak: 2000 })));
    await Profile.insertMany(Array.from({ length: 55 }, (_, i) => ({ clerkUserId: `x${i}`, username: `X${i}` })));
    const b = (await get("u4", "/api/ratings/board?scope=all&category=crown")).body;
    expect(b.rows).toHaveLength(50);
    expect(b.me).toMatchObject({ clerk_user_id: "u4", place: 58, value: 900, me: true });
  });
});

describe("category boards", () => {
  it("bid accuracy needs enough rounds, and practice games don't count", async () => {
    const made = (id: string) => ({ id, bid: 10, got: 12 });
    const missed = (id: string) => ({ id, bid: 30, got: 10 });
    // u1: 30 rounds, 24 made (80%). u2: 29 rounds, all made (not enough rounds).
    await game([...Array(24)].map(() => [made("u1"), made("u2")]).concat([...Array(5)].map(() => [missed("u1"), made("u2")])));
    await game([[missed("u1")]]);
    await game([...Array(40)].map(() => [made("u2"), made("bot:1")])); // practice
    const b = (await get("u1", "/api/ratings/board?scope=friends&category=bids")).body;
    expect(b.rows.map((r: any) => [r.clerk_user_id, r.value, r.detail])).toEqual([["u1", 80, 30]]);
    expect(b.min_rounds).toBe(30);
  });

  it("best streak, duels won, and the hall of shame among friends", async () => {
    await game([
      [{ id: "u1", bid: 10, got: 10 }, { id: "u2", bid: 10, got: 0, duels: [{ won: false }] }],
      [{ id: "u1", bid: 10, got: 10, duels: [{ won: true }, { won: true }] }, { id: "u2", bid: 10, got: 10, duels: [{ won: true, role: "target", delta: 0 }] }],
      [{ id: "u1", bid: 10, got: 0 }, { id: "u2", bid: 10, got: 10 }],
      [{ id: "u1", bid: 10, got: 10 }, { id: "u2", bid: 10, got: 10, duels: [{ won: true }] }],
    ], { chickens: { u2: 3, u1: 1 } });
    const streak = (await get("u1", "/api/ratings/board?scope=friends&category=streak")).body;
    expect(streak.rows.map((r: any) => [r.clerk_user_id, r.value])).toEqual([["u2", 3], ["u1", 2]]);
    const duels = (await get("u1", "/api/ratings/board?scope=friends&category=duels")).body;
    expect(duels.rows.map((r: any) => [r.clerk_user_id, r.value, r.detail])).toEqual([["u1", 2, 0], ["u2", 1, 1]]);
    const shame = (await get("u1", "/api/ratings/board?scope=friends&category=chicken")).body;
    expect(shame.rows.map((r: any) => [r.clerk_user_id, r.value])).toEqual([["u2", 3], ["u1", 1]]);
    expect((await get("u1", "/api/ratings/board?scope=all&category=chicken")).status).toBe(400);
  });

  it("this week ignores games from before Monday, and needs only 10 rounds for accuracy", async () => {
    const made = { id: "u3", bid: 10, got: 10 };
    await game([...Array(12)].map(() => [made, { id: "u4", bid: 10, got: 10 }]), { at: new Date(weekStart().getTime() - 60_000) });
    await game([...Array(10)].map(() => [made]));
    const b = (await get("u1", "/api/ratings/board?scope=week&category=bids")).body;
    expect(b.rows.map((r: any) => [r.clerk_user_id, r.value, r.detail])).toEqual([["u3", 100, 10]]);
    expect(b.min_rounds).toBe(10);
  });

  it("refuses unknown boards", async () => {
    expect((await get("u1", "/api/ratings/board?scope=galaxy&category=crown")).status).toBe(400);
    expect((await get("u1", "/api/ratings/board?scope=all&category=luck")).status).toBe(400);
  });
});
