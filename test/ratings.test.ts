// Crown Rating: the Elo maths, rating games, the back-fill of past games, and the routes.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { expected, ratingChanges, tierOf } from "../src/lib/elo.js";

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
const { GameStat } = await import("../src/models/GameStat.js");
const { Friendship } = await import("../src/models/Friendship.js");
const { rateGame, backfill } = await import("../src/services/ratingService.js");
const { GameState } = await import("../src/models/GameState.js");
const { RoomPlayer } = await import("../src/models/RoomPlayer.js");
const svc = await import("../src/services/gameService.js");
const { createRoom } = await import("../src/services/roomService.js");
const { sweepOnce } = await import("../src/lib/sweeper.js");

describe("Elo maths", () => {
  const p = (id: string, rating: number, games: number, rank: number) => ({ id, rating, games, rank });

  it("expects equal players to be even, and a 400-point favourite to win 10:1", () => {
    expect(expected(1000, 1000)).toBe(0.5);
    expect(expected(1400, 1000)).toBeCloseTo(10 / 11, 5);
  });

  it("moves newcomers faster than settled players, and is zero-sum between equals", () => {
    expect(ratingChanges([p("a", 1000, 0, 1), p("b", 1000, 0, 2)])).toEqual(new Map([["a", 32], ["b", -32]]));
    expect(ratingChanges([p("a", 1000, 9, 1), p("b", 1000, 9, 2)])).toEqual(new Map([["a", 16], ["b", -16]]));
    expect(ratingChanges([p("a", 1000, 9, 1), p("b", 1000, 9, 1)])).toEqual(new Map([["a", 0], ["b", 0]]));
  });

  it("scales a big table to about a duel's worth", () => {
    const c = ratingChanges([p("a", 1000, 9, 1), p("b", 1000, 9, 2), p("c", 1000, 9, 3), p("d", 1000, 9, 4)]);
    expect(c.get("a")).toBe(16);
    expect(c.get("d")).toBe(-16);
    expect(c.get("b")! + c.get("c")!).toBe(0);
  });

  it("gives an upset more than an expected win", () => {
    const upset = ratingChanges([p("low", 1000, 9, 1), p("high", 1400, 9, 2)]).get("low")!;
    const expectedWin = ratingChanges([p("high", 1400, 9, 1), p("low", 1000, 9, 2)]).get("high")!;
    expect(upset).toBeGreaterThan(25);
    expect(expectedWin).toBeLessThan(5);
  });

  it("halves gains from the same opponent after three games in a day, but not losses", () => {
    const times = (n: number) => () => n;
    const two = [p("a", 1000, 9, 1), p("b", 1000, 9, 2)];
    expect(ratingChanges(two, times(2)).get("a")).toBe(16); // 3rd game today: full
    expect(ratingChanges(two, times(3)).get("a")).toBe(8); // 4th: half
    expect(ratingChanges(two, times(4)).get("a")).toBe(4); // 5th: quarter
    expect(ratingChanges(two, times(4)).get("b")).toBe(-16);
  });

  it("counts a settled player's game against a newcomer half", () => {
    expect(ratingChanges([p("old", 1000, 9, 1), p("new", 1000, 0, 2)]).get("old")).toBe(8);
  });

  it("names the tiers", () => {
    expect([999, 1000, 1199, 1200, 1400, 1599, 1600].map(tierOf)).toEqual(["sipahi", "sardar", "sardar", "subahdar", "nawab", "nawab", "badshah"]);
  });
});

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
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  for (const u of ["u1", "u2", "u3", "u4"]) await Profile.create({ clerkUserId: u, username: `P${u.slice(1)}` });
});

async function call(user: string, path: string) {
  const res = await fetch(base + path, { headers: { "x-test-user": user } });
  return { status: res.status, body: (await res.json()) as any };
}

const gid = () => String(new mongoose.Types.ObjectId());
const rating = async (u: string) => (await Rating.findOne({ clerkUserId: u }).lean())?.rating;

describe("rating games", () => {
  it("ignores bots, needs two humans, and never rates a game twice", async () => {
    expect(await rateGame(gid(), [{ id: "u1", rank: 1 }, { id: "bot:1", rank: 2 }])).toBeNull();
    const g = gid();
    const c = await rateGame(g, [{ id: "u1", rank: 1 }, { id: "bot:1", rank: 2 }, { id: "u2", rank: 3 }]);
    expect(c).toEqual(new Map([["u1", 32], ["u2", -32]]));
    expect(await rateGame(g, [{ id: "u1", rank: 1 }, { id: "u2", rank: 2 }])).toBeNull();
    const r1 = await Rating.findOne({ clerkUserId: "u1" }).lean();
    expect(r1).toMatchObject({ rating: 1032, games: 1, peak: 1032 });
    expect((await Rating.findOne({ clerkUserId: "u2" }).lean())?.peak).toBe(1000);
  });

  it("puts players who walked out last", async () => {
    await rateGame(gid(), [{ id: "u1", rank: 1, left: true }, { id: "u2", rank: 2 }, { id: "u3", rank: 3 }]);
    expect(await rating("u1")).toBeLessThan(1000);
    expect(await rating("u2")).toBeGreaterThan(1000);
  });

  it("applies the same-opponent guard across a day", async () => {
    const start = Date.now() - 60 * 60_000;
    const gains: number[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await rateGame(gid(), [{ id: "u1", rank: 1 }, { id: "u2", rank: 2 }], new Date(start + i * 60_000));
      gains.push(c!.get("u1")!);
    }
    expect(gains[3]).toBeLessThan(gains[2] / 1.5);
    expect(gains[4]).toBeLessThan(gains[3]);
  });
});

describe("back-fill", () => {
  async function history(players: [string, number][], opts: { stat?: string; practice?: boolean; rounds?: number; at?: number } = {}) {
    const roomId = new mongoose.Types.ObjectId();
    const rounds = opts.rounds ?? 3;
    await GameHistory.create({
      roomId,
      roomName: "T",
      creatorId: players[0][0],
      cardsPerPlayer: 10,
      totalRounds: 3,
      players: players.map(([id, rank]) => ({ clerkUserId: id, username: id, finalScore: 10 - rank, rank })),
      rounds: Array.from({ length: rounds }, (_, i) => ({ roundNumber: i + 1, playerResults: [] })),
      completedAt: new Date(opts.at ?? Date.now()),
    });
    if (opts.stat) {
      await GameStat.create({ roomId: String(roomId), startedAt: new Date(), endReason: opts.stat, humans: players.length, practice: !!opts.practice, cardsPerPlayer: 10, roundsPlanned: 3 });
    }
  }

  it("rates finished past games oldest first, skips early ends and practice, and is safe to repeat", async () => {
    await history([["u1", 1], ["u2", 2]], { stat: "completed", at: Date.now() - 3000 });
    await history([["u2", 1], ["u1", 2]], { stat: "ended_by_host", at: Date.now() - 2000 });
    await history([["u3", 1], ["u4", 2]], { stat: "completed", practice: true });
    await history([["u3", 1], ["u4", 2]], { rounds: 3, at: Date.now() - 1000 }); // old game, all rounds played
    await history([["u4", 1], ["u3", 2]], { rounds: 1 }); // old game, stopped early
    expect(await backfill()).toBe(2);
    expect(await rating("u1")).toBe(1032);
    expect(await rating("u3")).toBe(1032);
    expect(await backfill()).toBe(0);
  });
});

describe("routes", () => {
  it("shows your rating, provisional until five games, with recent changes", async () => {
    const fresh = (await call("u1", "/api/ratings/me")).body;
    expect(fresh).toMatchObject({ rating: 1000, games: 0, tier: "sardar", provisional: true, games_to_settle: 5, place: null, recent: [] });
    for (let i = 0; i < 5; i++) await rateGame(gid(), [{ id: "u1", rank: 1 }, { id: `u${2 + (i % 3)}`, rank: 2 }], new Date(Date.now() - (10 - i) * 60_000));
    const me = (await call("u1", "/api/ratings/me")).body;
    expect(me.provisional).toBe(false);
    expect(me.place).toBe(1);
    expect(me.recent).toHaveLength(5);
    expect(me.recent[0].delta).toBeGreaterThan(0);
  });

  it("ranks you among your friends only", async () => {
    await Friendship.create({ a: "u1", b: "u2", requesterId: "u1", status: "accepted" });
    await rateGame(gid(), [{ id: "u2", rank: 1 }, { id: "u3", rank: 2 }]);
    const board = (await call("u1", "/api/ratings/friends")).body;
    expect(board.map((r: any) => [r.clerk_user_id, r.rating, r.me])).toEqual([
      ["u2", 1032, false],
      ["u1", 1000, true],
    ]);
  });

  it("shows a game's changes only to its players", async () => {
    const g = gid();
    await rateGame(g, [{ id: "u1", rank: 1 }, { id: "u2", rank: 2 }]);
    const mine = (await call("u1", `/api/ratings/game/${g}`)).body;
    expect(mine.u1).toMatchObject({ before: 1000, after: 1032, delta: 32, tier: "sardar", provisional: true });
    expect(mine.u2.delta).toBe(-32);
    expect((await call("u3", `/api/ratings/game/${g}`)).body).toEqual({});
    expect((await call("u3", "/api/ratings/game/nope")).status).toBe(400);
  });
});

describe("a real game", () => {
  it("rates both players when a two-player game is played to the end", async () => {
    const { room } = await createRoom({ name: "Duel", creatorId: "u1", username: "P1", cardsPerPlayer: 10, totalRounds: 1, passwordHash: null, roastMode: false, challengeMode: false });
    const roomId = String(room._id);
    await RoomPlayer.create({ roomId, clerkUserId: "u2", username: "P2", seatOrder: 2 });
    await svc.startGame(roomId, "u1");
    // Let the turn timer play every move (the autopilot plays for whoever is slow).
    for (let step = 0; step < 300; step++) {
      const gs = await GameState.findOne({ roomId });
      if (!gs) break; // finished and archived
      if (gs.phase === "scoring") {
        await svc.markReady(roomId, "u1").catch(() => {});
        await svc.markReady(roomId, "u2").catch(() => {});
        continue;
      }
      await GameState.updateOne({ roomId }, { $set: { turnDeadline: new Date(Date.now() - 1) } });
      await sweepOnce();
    }
    expect(await GameState.exists({ roomId })).toBeNull();
    const events = await RatingEvent.find({ gameId: roomId }).lean();
    expect(events.map((e) => e.clerkUserId).sort()).toEqual(["u1", "u2"]);
    expect(events.reduce((n, e) => n + e.delta, 0)).toBe(0);
    expect(await Rating.countDocuments({})).toBe(2);
  }, 60_000);
});
