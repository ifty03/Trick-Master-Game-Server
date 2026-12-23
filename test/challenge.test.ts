// Challenge mode: today's rule (right +stake, wrong −stake, at the end of this file)
// and the older duel rule, which games already running finish under: the limits,
// the challenge window, and whole rounds against a real (in-memory) database.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import {
  applyBid,
  CHALLENGE_REPLY_MS,
  CHALLENGE_WINDOW_MS,
  currentActor,
  deal,
  EngineError,
  initialState,
  issueChallenge,
  respondChallenge,
  startPlay,
  type EngineState,
} from "../src/lib/engine.js";
import { calculateRoundResults, challengeStakeFor, type Challenge, type PlayerInput } from "../src/lib/gameLogic.js";
import { Room } from "../src/models/Room.js";
import { RoomPlayer } from "../src/models/RoomPlayer.js";
import { GameState } from "../src/models/GameState.js";
import { GameHistory } from "../src/models/GameHistory.js";
import * as svc from "../src/services/gameService.js";
import { mapGameState, viewFor } from "../src/lib/serialize.js";
import { sweepOnce } from "../src/lib/sweeper.js";

const P = (n: number): PlayerInput[] =>
  Array.from({ length: n }, (_, i) => ({ clerkUserId: `u${i + 1}`, username: `P${i + 1}`, seatOrder: i + 1 }));

const duel = (challengerId: string, targetId: string, status: Challenge["status"] = "accepted"): Challenge => ({
  challengerId,
  targetId,
  status,
  createdAt: 0,
  expiresAt: 1,
});

const points = (r: ReturnType<typeof calculateRoundResults>) => Object.fromEntries(r.map((x) => [x.clerk_user_id, x.points_earned]));

describe("duel scoring (C = u1 challenges T = u2)", () => {
  const players = P(3);
  const bids = { u1: 30, u2: 40, u3: 20 };

  it("T makes, C makes: T gets 2 × T.b, C gets 0", () => {
    const r = calculateRoundResults(players, bids, { u1: 30, u2: 40, u3: 0 }, [duel("u1", "u2")]);
    expect(points(r)).toEqual({ u1: 0, u2: 80, u3: 0 });
  });

  it("T makes, C misses: T gets 2 × T.b, C gets −C.b", () => {
    const r = calculateRoundResults(players, bids, { u1: 10, u2: 45, u3: 20 }, [duel("u1", "u2")]);
    expect(points(r)).toEqual({ u1: -30, u2: 80, u3: 20 });
  });

  it("T misses, C makes: T gets −T.b, C gets C.b + T.b", () => {
    const r = calculateRoundResults(players, bids, { u1: 35, u2: 5, u3: 20 }, [duel("u1", "u2")]);
    expect(points(r)).toEqual({ u1: 70, u2: -40, u3: 20 });
  });

  it("T misses, C misses: T gets −T.b, C gets T.b", () => {
    const r = calculateRoundResults(players, bids, { u1: 0, u2: 0, u3: 20 }, [duel("u1", "u2")]);
    expect(points(r)).toEqual({ u1: 40, u2: -40, u3: 20 });
  });

  it("records each duel for the history", () => {
    const r = calculateRoundResults(players, bids, { u1: 35, u2: 5, u3: 20 }, [duel("u1", "u2")]);
    expect(r.find((x) => x.clerk_user_id === "u1")!.duels).toEqual([
      { role: "challenger", opponentId: "u2", opponentName: "P2", won: true, delta: 40 },
    ]);
    expect(r.find((x) => x.clerk_user_id === "u2")!.duels).toEqual([
      { role: "target", opponentId: "u1", opponentName: "P1", won: false, delta: -40 },
    ]);
    expect(r.find((x) => x.clerk_user_id === "u3")!.duels).toBeUndefined();
  });

  it("adds up both duels for a player who sent one and received one", () => {
    // u1 challenges u2, u3 challenges u1. Everyone makes their bid.
    const r = calculateRoundResults(players, bids, { u1: 30, u2: 40, u3: 20 }, [duel("u1", "u2"), duel("u3", "u1")]);
    // u1: 30 base, −30 (u2 made), +30 (u1 made as target) = 30
    // u2: 40 base, +40 = 80 · u3: 20 base, −20 (u1 made) = 0
    expect(points(r)).toEqual({ u1: 30, u2: 80, u3: 0 });
  });

  it("ignores declined, expired and pending challenges", () => {
    const r = calculateRoundResults(players, bids, { u1: 0, u2: 0, u3: 0 }, [
      duel("u1", "u2", "declined"),
      duel("u3", "u1", "expired"),
      duel("u2", "u3", "pending"),
    ]);
    expect(points(r)).toEqual({ u1: 0, u2: 0, u3: 0 });
  });
});

function toWindow(players: PlayerInput[], bids: Record<string, number>, challengeMode = true): EngineState {
  let s = deal(initialState(players), players, 2);
  while (s.phase === "bidding") {
    const a = currentActor(s, players)!;
    s = applyBid(s, players, a.clerkUserId, bids[a.clerkUserId], { challengeMode });
  }
  return s;
}

describe("challenge window rules", () => {
  const players = P(3);
  const bids = { u1: 30, u2: 40, u3: 0 };

  it("opens after the bids only in challenge mode, and only if someone bid above 0", () => {
    expect(toWindow(players, bids).phase).toBe("challenge");
    expect(toWindow(players, bids, false).phase).toBe("playing");
    expect(toWindow(players, { u1: 0, u2: 0, u3: 0 }).phase).toBe("playing");
  });

  it("enforces the limits", () => {
    let s = toWindow(players, bids);
    const t = 1000;
    expect(() => issueChallenge(s, players, "u1", "u1", t)).toThrow(EngineError);
    expect(() => issueChallenge(s, players, "u1", "u3", t)).toThrow(/bid 0/);
    expect(() => issueChallenge(s, players, "u1", "u2", t, () => false)).toThrow(/away/);
    expect(() => issueChallenge(s, players, "u9", "u2", t)).toThrow(EngineError);

    s = issueChallenge(s, players, "u1", "u2", t);
    expect(() => issueChallenge(s, players, "u1", "u3", t)).toThrow(EngineError); // u1 already sent one
    expect(() => issueChallenge(s, players, "u3", "u2", t)).toThrow(/already been challenged/);
    // u2 can still send one, and u1 can still receive one
    s = issueChallenge(s, players, "u2", "u1", t);
    expect(s.challenges!.map((c) => [c.challengerId, c.targetId, c.status])).toEqual([
      ["u1", "u2", "pending"],
      ["u2", "u1", "pending"],
    ]);
  });

  it("lets only the target answer, and only in time", () => {
    let s = issueChallenge(toWindow(players, bids), players, "u1", "u2", 1000);
    expect(() => respondChallenge(s, "u1", true, 1001)).toThrow(/No challenge/);
    expect(() => respondChallenge(s, "u2", true, 1000 + CHALLENGE_REPLY_MS + 1)).toThrow(/Too late/);
    s = respondChallenge(s, "u2", true, 1500);
    expect(s.challenges![0].status).toBe("accepted");
  });

  it("starts play with the first player after the dealer, lapsing unanswered challenges", () => {
    const s0 = issueChallenge(toWindow(players, bids), players, "u1", "u2", 1000);
    const s = startPlay(s0, players);
    expect(s.phase).toBe("playing");
    expect(s.currentTurnSeat).toBe(2); // dealer is seat 1
    expect(s.challenges![0].status).toBe("expired");
  });
});

// ---------------------------------------------------------------------------

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
});

/** `stake: true` plays by today's rule; otherwise a game that began under the old duel rule. */
async function newGame(opts: { challenge?: boolean; rounds?: number; stake?: boolean } = {}) {
  const room = await Room.create({
    name: "Duel table",
    creatorId: "u1",
    status: "waiting",
    cardsPerPlayer: 2,
    totalRounds: opts.rounds ?? 2,
    challengeMode: opts.challenge ?? true,
  });
  const roomId = String(room._id);
  for (let i = 1; i <= 3; i++) await RoomPlayer.create({ roomId, clerkUserId: `u${i}`, username: `P${i}`, seatOrder: i });
  await svc.startGame(roomId, "u1");
  if (!opts.stake) await GameState.updateOne({ roomId }, { $set: { challengeStake: null } });
  return roomId;
}

const state = async (roomId: string) => (await GameState.findOne({ roomId }))!;
const seatUser = async (roomId: string, seat: number) => (await RoomPlayer.findOne({ roomId, seatOrder: seat }))!.clerkUserId;

async function dealAndBid(roomId: string, bids: Record<string, number>) {
  let gs = await state(roomId);
  if (gs.phase === "dealing") await svc.shuffleAndDeal(roomId, await seatUser(roomId, gs.dealerSeat));
  gs = await state(roomId);
  while (gs.phase === "bidding") {
    const u = await seatUser(roomId, gs.currentTurnSeat);
    await svc.submitBid(roomId, u, bids[u]);
    gs = await state(roomId);
  }
  return gs;
}

async function playOut(roomId: string) {
  let gs = await state(roomId);
  while (gs && gs.phase === "playing") {
    const u = await seatUser(roomId, gs.currentTurnSeat);
    await svc.playCard(roomId, u, (gs.hands as Record<string, number[]>)[u][0]);
    gs = (await GameState.findOne({ roomId }))!;
  }
  return gs;
}

describe("challenges in a real game", () => {
  it("runs the window, applies the duel to the round, and shows it on the results", async () => {
    const roomId = await newGame();
    // u2 bids far more than anyone can take, so u2 will miss.
    let gs = await dealAndBid(roomId, { u1: 0, u2: 9999, u3: 0 });
    expect(gs.phase).toBe("challenge");
    const windowEnds = gs.turnDeadline!.getTime() - Date.now();
    expect(windowEnds).toBeGreaterThan(CHALLENGE_WINDOW_MS - 2000);

    await svc.throwChallenge(roomId, "u1", "u2");
    await expect(svc.throwChallenge(roomId, "u3", "u2")).rejects.toThrow(/already been challenged/);
    await svc.answerChallenge(roomId, "u2", true);
    gs = await state(roomId);
    expect(gs.phase).toBe("challenge"); // still waiting for everyone to be done

    for (const u of ["u1", "u2", "u3"]) await svc.challengeDone(roomId, u);
    gs = await state(roomId);
    expect(gs.phase).toBe("playing");

    gs = await playOut(roomId);
    expect(gs.phase).toBe("scoring");
    const scores = gs.scores as Record<string, number>;
    // u2 missed: −9999. u1 bid 0 and made it: 0 + 9999 bonus.
    expect(scores.u2).toBe(-9999);
    expect(scores.u1).toBe(9999);
    const results = gs.lastRoundResults as any[];
    expect(results.find((r) => r.clerk_user_id === "u1").duels[0]).toMatchObject({ role: "challenger", won: true, delta: 9999 });
  });

  it("gives a decliner the chicken nickname for that round only, with no points lost", async () => {
    const roomId = await newGame();
    await dealAndBid(roomId, { u1: 0, u2: 20, u3: 0 });
    await svc.throwChallenge(roomId, "u3", "u2");
    await svc.answerChallenge(roomId, "u2", false);
    let gs = await state(roomId);
    expect((gs as any).nicknames.u2).toEqual({ id: "chicken", by: "u3" });

    for (const u of ["u1", "u2", "u3"]) await svc.challengeDone(roomId, u);
    gs = await playOut(roomId);
    expect(gs.phase).toBe("scoring");
    expect((gs as any).nicknames).toEqual({}); // round over: the chicken is gone
    const r = (gs.lastRoundResults as any[]).find((x) => x.clerk_user_id === "u2");
    expect(r.duels).toBeUndefined();
    expect(r.points_earned).toBeGreaterThanOrEqual(0);
  });

  it("keeps the window open for a pending answer, then lapses it and plays on", async () => {
    const roomId = await newGame();
    await dealAndBid(roomId, { u1: 10, u2: 20, u3: 0 });
    // Shorten the window so the reply time outlasts it.
    await GameState.updateOne({ roomId }, { $set: { turnDeadline: new Date(Date.now() + 1000) } });
    await svc.throwChallenge(roomId, "u1", "u2");
    let gs = await state(roomId);
    expect(gs.turnDeadline!.getTime()).toBeGreaterThan(Date.now() + CHALLENGE_REPLY_MS - 1000);

    await GameState.updateOne({ roomId }, { $set: { turnDeadline: new Date(Date.now() - 1) } });
    await sweepOnce();
    gs = await state(roomId);
    expect(gs.phase).toBe("playing");
    expect((gs.challenges as any[])[0].status).toBe("expired");
  });

  it("won't let anyone challenge a player who is away", async () => {
    const roomId = await newGame();
    await dealAndBid(roomId, { u1: 10, u2: 20, u3: 0 });
    await RoomPlayer.updateOne({ roomId, clerkUserId: "u2" }, { $set: { status: "autopilot" } });
    await expect(svc.throwChallenge(roomId, "u1", "u2")).rejects.toThrow(/away/);
  });

  it("skips the window when nobody is online to use it", async () => {
    const roomId = await newGame();
    let gs = await state(roomId);
    await svc.shuffleAndDeal(roomId, await seatUser(roomId, gs.dealerSeat));
    await RoomPlayer.updateMany({ roomId }, { $set: { status: "autopilot" } });
    gs = await state(roomId);
    while (gs.phase === "bidding") {
      await svc.submitBid(roomId, await seatUser(roomId, gs.currentTurnSeat), 10);
      gs = await state(roomId);
    }
    expect(gs.phase).toBe("playing");
  });

  it("has no window at tables made without challenge mode (older apps)", async () => {
    const roomId = await newGame({ challenge: false });
    const gs = await dealAndBid(roomId, { u1: 10, u2: 20, u3: 0 });
    expect(gs.phase).toBe("playing");
  });

  it("saves the duels in the game history", async () => {
    const roomId = await newGame({ rounds: 1 });
    await dealAndBid(roomId, { u1: 0, u2: 9999, u3: 0 });
    await svc.throwChallenge(roomId, "u1", "u2");
    await svc.answerChallenge(roomId, "u2", true);
    for (const u of ["u1", "u2", "u3"]) await svc.challengeDone(roomId, u);
    await playOut(roomId);
    const h = (await GameHistory.findOne({ roomId }).lean())!;
    const pr = h.rounds[0].playerResults.find((p) => p.clerkUserId === "u1")!;
    expect((pr as any).duels[0]).toMatchObject({ role: "challenger", opponentName: "P2", won: true, delta: 9999 });
    expect(h.players.find((p) => p.clerkUserId === "u2")!.finalScore).toBe(-9999);
  });
});

describe("the simple rule: right +stake, wrong −stake", () => {
  const players = P(3);
  const bids = { u1: 30, u2: 40, u3: 20 };

  it("moves only the challenger's score", () => {
    const right = calculateRoundResults(players, bids, { u1: 0, u2: 0, u3: 20 }, [duel("u1", "u2")], 100);
    expect(points(right)).toEqual({ u1: 100, u2: 0, u3: 20 }); // u2 missed: 0 as usual
    const wrong = calculateRoundResults(players, bids, { u1: 30, u2: 40, u3: 0 }, [duel("u1", "u2")], 100);
    expect(points(wrong)).toEqual({ u1: -70, u2: 40, u3: 0 }); // u2 made it: 40 as usual
  });

  it("is worth less at small tables", () => {
    expect([challengeStakeFor(4, 10), challengeStakeFor(3, 10), challengeStakeFor(10, 5)]).toEqual([100, 100, 100]);
    expect([challengeStakeFor(2, 10), challengeStakeFor(4, 7)]).toEqual([50, 50]);
    expect([challengeStakeFor(3, 5), challengeStakeFor(2, 5)]).toEqual([25, 25]);
  });

  it("counts at once, and not on the same player two rounds in a row", () => {
    const open = (n: number, last: Record<string, string>): EngineState => ({
      ...toWindow(P(n), { u1: 30, u2: 40, u3: 20 }),
      challengeStake: 100,
      lastChallenged: last,
    });
    const s = issueChallenge(open(3, { u3: "u2" }), players, "u1", "u2", 1000);
    expect(s.challenges![0].status).toBe("accepted");
    expect(() => issueChallenge(s, players, "u1", "u3", 1000)).toThrow(/already threw/);
    expect(() => issueChallenge(open(3, { u1: "u2" }), players, "u1", "u2", 1000)).toThrow(/last round/);
    expect(issueChallenge(open(3, { u1: "u2" }), players, "u1", "u3", 1000).challenges).toHaveLength(1);
    // With two players there is nobody else to pick.
    expect(issueChallenge(open(2, { u1: "u2" }), P(2), "u1", "u2", 1000).challenges).toHaveLength(1);
  });

  it("plays through a real game: stake, 🐔, history and the next round's limit", async () => {
    const roomId = await newGame({ stake: true });
    await dealAndBid(roomId, { u1: 0, u2: 9999, u3: 0 });
    await svc.throwChallenge(roomId, "u1", "u2");
    let gs = await state(roomId);
    expect(gs.challengeStake).toBe(25);
    expect((gs.challenges as any[])[0].status).toBe("accepted");
    expect(gs.readyPlayers).toEqual(["u1"]);

    // The last one to act leaves a moment to see the challenge, then play starts.
    await svc.challengeDone(roomId, "u2");
    expect((await state(roomId)).phase).toBe("challenge");
    await svc.challengeDone(roomId, "u3");
    gs = await playOut(roomId);
    expect(gs.phase).toBe("scoring");
    expect(gs.scores).toMatchObject({ u1: 25, u2: 0, u3: 0 });
    expect((gs as any).nicknames.u2).toEqual({ id: "chicken", by: "u1" });
    expect(mapGameState(gs).challenge_stake).toBe(25);

    for (const u of ["u1", "u2", "u3"]) await svc.markReady(roomId, u);
    await dealAndBid(roomId, { u1: 0, u2: 9999, u3: 0 });
    await expect(svc.throwChallenge(roomId, "u1", "u2")).rejects.toThrow(/last round/);
    await svc.throwChallenge(roomId, "u3", "u2");
    for (const u of ["u1", "u2"]) await svc.challengeDone(roomId, u);
    expect((await state(roomId)).phase).toBe("playing");
    await playOut(roomId);
    const h = (await GameHistory.findOne({ roomId }).lean())!;
    expect((h.roastStats as any).u2).toEqual({ chicken: 2 });
  });

  it("starts play shortly after the last challenge", async () => {
    const roomId = await newGame({ stake: true });
    await dealAndBid(roomId, { u1: 0, u2: 9999, u3: 0 });
    for (const u of ["u2", "u3"]) await svc.challengeDone(roomId, u);
    await svc.throwChallenge(roomId, "u1", "u2");
    const gs = await state(roomId);
    expect(gs.phase).toBe("challenge");
    expect(gs.turnDeadline!.getTime() - Date.now()).toBeLessThanOrEqual(svc.CHALLENGE_SHOW_MS);
  });

  it("never sends another player's sealed bid", async () => {
    const roomId = await newGame({ stake: true });
    let gs = await state(roomId);
    await svc.shuffleAndDeal(roomId, await seatUser(roomId, gs.dealerSeat));
    gs = await state(roomId);
    const first = await seatUser(roomId, gs.currentTurnSeat);
    await svc.submitBid(roomId, first, 35);
    const full = mapGameState(await state(roomId));
    const other = ["u1", "u2", "u3"].find((u) => u !== first)!;
    expect(viewFor(full, first).bids[first]).toBe(35);
    expect(viewFor(full, other).bids[first]).toBe(0); // only that they have bid
    expect(viewFor(full, other).bids[other]).toBeNull();
    expect(viewFor(full, undefined).bids[first]).toBe(0);
  });
});
