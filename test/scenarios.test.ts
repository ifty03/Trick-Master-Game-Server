// End-to-end game scenarios against a real (in-memory) MongoDB. These cover the
// situations that used to freeze tables: a player dropping mid-trick, the
// server restarting mid-turn, players quitting, and the host disappearing.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Room } from "../src/models/Room.js";
import { RoomPlayer } from "../src/models/RoomPlayer.js";
import { GameState } from "../src/models/GameState.js";
import { GameHistory } from "../src/models/GameHistory.js";
import * as svc from "../src/services/gameService.js";
import { sweepOnce, maintainAll } from "../src/lib/sweeper.js";
import { TURN_MS } from "../src/lib/deadlines.js";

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

async function newGame(n: number, opts: { cards?: number; rounds?: number } = {}) {
  const room = await Room.create({
    name: "Test table",
    creatorId: "u1",
    status: "waiting",
    cardsPerPlayer: opts.cards ?? 2,
    totalRounds: opts.rounds ?? 2,
  });
  const roomId = String(room._id);
  for (let i = 1; i <= n; i++) {
    await RoomPlayer.create({ roomId, clerkUserId: `u${i}`, username: `P${i}`, seatOrder: i });
  }
  await svc.startGame(roomId, "u1");
  return roomId;
}

async function state(roomId: string) {
  return (await GameState.findOne({ roomId }))!;
}

async function seatUser(roomId: string, seat: number) {
  return (await RoomPlayer.findOne({ roomId, seatOrder: seat }))!.clerkUserId;
}

/** Pretend the current deadline has passed, then run the sweeper once. */
async function expireAndSweep(roomId: string) {
  await GameState.updateOne({ roomId }, { $set: { turnDeadline: new Date(Date.now() - 1) } });
  await sweepOnce();
}

/** Let the server act until the game ends (or give up after many steps). */
async function runToEnd(roomId: string, maxSteps = 500) {
  for (let i = 0; i < maxSteps; i++) {
    if (!(await GameState.findOne({ roomId }))) return i;
    await expireAndSweep(roomId);
  }
  throw new Error("game did not finish");
}

async function dealIfNeeded(roomId: string) {
  const gs = await state(roomId);
  if (gs.phase === "dealing") await svc.shuffleAndDeal(roomId, await seatUser(roomId, gs.dealerSeat));
}

async function bidAll(roomId: string) {
  let gs = await state(roomId);
  while (gs.phase === "bidding") {
    await svc.submitBid(roomId, await seatUser(roomId, gs.currentTurnSeat), 0);
    gs = await state(roomId);
  }
}

async function playCurrent(roomId: string) {
  const gs = await state(roomId);
  const u = await seatUser(roomId, gs.currentTurnSeat);
  const hand = (gs.hands as Record<string, number[]>)[u];
  await svc.playCard(roomId, u, hand[0]);
  return u;
}

describe("player drops", () => {
  it("finishes the trick when the last player to act drops (old freeze bug)", async () => {
    const roomId = await newGame(5);
    await dealIfNeeded(roomId);
    await bidAll(roomId);
    for (let i = 0; i < 4; i++) await playCurrent(roomId);

    let gs = await state(roomId);
    expect(gs.currentTrick).toHaveLength(4);
    const dropped = await seatUser(roomId, gs.currentTurnSeat);

    await svc.setPlayerAway(roomId, dropped);
    gs = await state(roomId);
    // Their wait is cut to the "away" window
    expect(gs.turnDeadline!.getTime() - Date.now()).toBeLessThanOrEqual(TURN_MS.away + 50);
    expect((await RoomPlayer.findOne({ roomId, clerkUserId: dropped }))!.status).toBe("away");

    await expireAndSweep(roomId);
    gs = await state(roomId);
    expect(gs.currentTrick).toHaveLength(0); // trick resolved
    expect(Object.values(gs.hands as Record<string, number[]>).every((h) => h.length === 1)).toBe(true);
    expect((await RoomPlayer.findOne({ roomId, clerkUserId: dropped }))!.status).toBe("autopilot");
    expect(await RoomPlayer.countDocuments({ roomId })).toBe(5); // nobody deleted
  });

  it("gives the seat back when the player reconnects", async () => {
    const roomId = await newGame(3);
    await svc.setPlayerAway(roomId, "u2");
    await svc.hostSetAutopilot(roomId, "u1", "u2");
    expect((await RoomPlayer.findOne({ roomId, clerkUserId: "u2" }))!.status).toBe("autopilot");
    await svc.setPlayerOnline(roomId, "u2");
    const p = (await RoomPlayer.findOne({ roomId, clerkUserId: "u2" }))!;
    expect(p.status).toBe("online");
    expect(p.awaySince).toBeNull();
  });

  it("keeps going when a dropped player never comes back", async () => {
    const roomId = await newGame(4, { cards: 3, rounds: 2 });
    await svc.setPlayerAway(roomId, "u3");
    await runToEnd(roomId);
    const h = (await GameHistory.findOne({ roomId }))!;
    expect(h.players).toHaveLength(4);
    expect(h.rounds).toHaveLength(2);
  });
});

describe("server restart", () => {
  it("resumes a game whose deadline passed while the server was down", async () => {
    const roomId = await newGame(3);
    await dealIfNeeded(roomId);
    const before = await state(roomId);
    expect(before.phase).toBe("bidding");

    // Restart: sockets gone, everyone becomes away until their app reconnects
    const n = await svc.markEveryoneAwayAfterRestart();
    expect(n).toBe(3);

    await expireAndSweep(roomId);
    const after = await state(roomId);
    const bidder = await seatUser(roomId, before.currentTurnSeat);
    expect((after.bids as Record<string, number | null>)[bidder]).not.toBeNull();
    expect(after.currentTurnSeat).not.toBe(before.currentTurnSeat);
  });
});

describe("upgrade from the old server", () => {
  it("picks up games saved before status and deadlines existed", async () => {
    const roomId = await newGame(3);
    await RoomPlayer.collection.updateMany({}, { $unset: { status: "" } });
    await GameState.collection.updateOne({}, { $set: { turnDeadline: null } });
    expect(await svc.markEveryoneAwayAfterRestart()).toBe(3);
    expect((await state(roomId)).turnDeadline).not.toBeNull();
    await expireAndSweep(roomId);
    expect((await state(roomId)).phase).toBe("bidding"); // dealer was dealt for
  });
});

describe("quitting", () => {
  it("keeps a quitter's seat and score and lets the bot finish it", async () => {
    const roomId = await newGame(3, { cards: 2, rounds: 2 });
    await svc.leaveGame(roomId, "u2");
    const p = (await RoomPlayer.findOne({ roomId, clerkUserId: "u2" }))!;
    expect(p.status).toBe("left");
    await runToEnd(roomId);
    const h = (await GameHistory.findOne({ roomId }))!;
    expect(h.players.map((x) => x.clerkUserId).sort()).toEqual(["u1", "u2", "u3"]);
  });

  it("ends and saves the game when fewer than 2 players remain", async () => {
    const roomId = await newGame(2);
    await svc.leaveGame(roomId, "u2");
    expect(await GameState.findOne({ roomId })).toBeNull();
    expect(await GameHistory.findOne({ roomId })).not.toBeNull();
  });

  it("is not offered as a game to rejoin after quitting", async () => {
    const roomId = await newGame(3);
    await svc.leaveGame(roomId, "u3");
    const mine = await RoomPlayer.find({ clerkUserId: "u3", status: { $ne: "left" } });
    expect(mine.map((m) => String(m.roomId))).not.toContain(roomId);
  });
});

describe("host", () => {
  it("passes the host role on when the host quits", async () => {
    const roomId = await newGame(3);
    await svc.leaveGame(roomId, "u1");
    const room = (await Room.findById(roomId))!;
    expect(room.creatorId).not.toBe("u1");
  });

  it("passes the host role on when the host is away too long", async () => {
    const roomId = await newGame(3);
    await svc.setPlayerAway(roomId, "u1");
    await RoomPlayer.updateOne({ roomId, clerkUserId: "u1" }, { awaySince: new Date(Date.now() - 60_000) });
    await maintainAll();
    expect((await Room.findById(roomId))!.creatorId).not.toBe("u1");
  });

  it("only lets the host use table controls", async () => {
    const roomId = await newGame(3);
    await expect(svc.hostKick(roomId, "u2", "u3")).rejects.toThrow(/host/i);
    await expect(svc.hostEndGame(roomId, "u2")).rejects.toThrow(/host/i);
    await svc.hostEndGame(roomId, "u1");
    expect(await GameHistory.findOne({ roomId })).not.toBeNull();
  });

  it("ends a game nobody has been online in for 5 minutes", async () => {
    const roomId = await newGame(3);
    await RoomPlayer.updateMany({ roomId }, { status: "away", awaySince: new Date(Date.now() - 6 * 60_000) });
    await maintainAll();
    expect(await GameState.findOne({ roomId })).toBeNull();
    expect(await GameHistory.findOne({ roomId })).not.toBeNull();
  });
});

describe("round results", () => {
  async function toScoring(roomId: string) {
    await dealIfNeeded(roomId);
    await bidAll(roomId);
    while ((await state(roomId)).phase === "playing") await playCurrent(roomId);
  }

  it("starts the next round once every connected player is ready", async () => {
    const roomId = await newGame(3, { cards: 1, rounds: 2 });
    await toScoring(roomId);
    expect((await state(roomId)).phase).toBe("scoring");
    await svc.markReady(roomId, "u2"); // not the host — allowed now
    await svc.markReady(roomId, "u3");
    expect((await state(roomId)).phase).toBe("scoring");
    await svc.markReady(roomId, "u1");
    expect((await state(roomId)).phase).toBe("dealing");
  });

  it("auto-advances when the scoring deadline passes", async () => {
    const roomId = await newGame(3, { cards: 1, rounds: 2 });
    await toScoring(roomId);
    await expireAndSweep(roomId);
    expect((await state(roomId)).currentRound).toBe(2);
  });
});

describe("concurrency", () => {
  it("handles a real move and an autopilot move arriving together", async () => {
    const roomId = await newGame(3);
    await dealIfNeeded(roomId);
    const gs = await state(roomId);
    const bidder = await seatUser(roomId, gs.currentTurnSeat);
    await GameState.updateOne({ roomId }, { $set: { turnDeadline: new Date(Date.now() - 1) } });
    const results = await Promise.allSettled([svc.submitBid(roomId, bidder, 10), sweepOnce()]);
    // Exactly one bid lands for that seat; the other is rejected or skipped, never corrupting state
    const after = await state(roomId);
    const bids = after.bids as Record<string, number | null>;
    expect(bids[bidder]).not.toBeNull();
    expect(Object.values(bids).filter((b) => b !== null)).toHaveLength(1);
    expect(results.every((r) => r.status === "fulfilled" || /turn/i.test(String((r as any).reason)))).toBe(true);
  });

  it("plays a whole game with nobody touching it", async () => {
    const roomId = await newGame(5, { cards: 3, rounds: 3 });
    await RoomPlayer.updateMany({ roomId }, { status: "autopilot", awaySince: new Date() });
    const steps = await runToEnd(roomId);
    expect(steps).toBeGreaterThan(0);
    const h = (await GameHistory.findOne({ roomId }))!;
    expect(h.rounds).toHaveLength(3);
  });
});

describe("taps that arrive after the time ran out", () => {
  it("are not errors: the player just gets the game as it is now", async () => {
    const roomId = await newGame(3);
    let gs = await state(roomId);
    const dealer = await seatUser(roomId, gs.dealerSeat);
    // Time ran out and the autopilot dealt: the dealer's late tap changes nothing.
    await expireAndSweep(roomId);
    expect((await state(roomId)).phase).toBe("bidding");
    expect((await svc.shuffleAndDeal(roomId, dealer)).phase).toBe("bidding");

    // A late bid after the autopilot already bid for you is ignored, not refused.
    gs = await state(roomId);
    const first = await seatUser(roomId, gs.currentTurnSeat);
    await expireAndSweep(roomId);
    const autoBid = (await state(roomId)).bids[first];
    expect(autoBid).not.toBeNull();
    await svc.submitBid(roomId, first, 999);
    expect((await state(roomId)).bids[first]).toBe(autoBid);

    // Bidding out of turn is the same: nothing happens.
    gs = await state(roomId);
    const onTurn = await seatUser(roomId, gs.currentTurnSeat);
    const waiting = ["u1", "u2", "u3"].find((u) => u !== onTurn && u !== first)!;
    await svc.submitBid(roomId, waiting, 5);
    expect((await state(roomId)).bids[waiting]).toBeNull();

    // Late taps in the challenge window and on round results are harmless too.
    await bidAll(roomId);
    await expect(svc.throwChallenge(roomId, "u1", "u2")).resolves.toBeTruthy();
    await expect(svc.answerChallenge(roomId, "u2", true)).resolves.toBeTruthy();
    await expect(svc.challengeDone(roomId, "u3")).resolves.toBeTruthy();
    await expect(svc.markReady(roomId, "u1")).resolves.toBeTruthy();
    // A late card is ignored when it's no longer your turn.
    gs = await state(roomId);
    if (gs.phase === "playing") {
      const turnUser = await seatUser(roomId, gs.currentTurnSeat);
      const other = ["u1", "u2", "u3"].find((u) => u !== turnUser)!;
      const before = JSON.stringify((await state(roomId)).hands);
      await expect(svc.playCard(roomId, other, (gs.hands as any)[other][0])).resolves.toBeTruthy();
      expect(JSON.stringify((await state(roomId)).hands)).toBe(before);
    }
  });

  it("still refuses outsiders and real mistakes", async () => {
    const roomId = await newGame(3);
    await expect(svc.shuffleAndDeal(roomId, "stranger")).rejects.toThrow(/not in this game/);
    await dealIfNeeded(roomId);
    await bidAll(roomId);
    const gs = await state(roomId);
    if (gs.phase === "playing") {
      const turnUser = await seatUser(roomId, gs.currentTurnSeat);
      await expect(svc.playCard(roomId, turnUser, 99999)).rejects.toThrow(/not in your hand/);
    }
  });
});
