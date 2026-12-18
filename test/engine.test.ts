import { describe, expect, it } from "vitest";
import {
  applyBid,
  applyPlay,
  currentActor,
  deal,
  EngineError,
  initialState,
  nextRound,
  type EngineState,
} from "../src/lib/engine.js";
import type { PlayerInput } from "../src/lib/gameLogic.js";

const P = (n: number): PlayerInput[] =>
  Array.from({ length: n }, (_, i) => ({ clerkUserId: `u${i + 1}`, username: `P${i + 1}`, seatOrder: i + 1 }));

function dealt(players: PlayerInput[], hands: Record<string, number[]>): EngineState {
  return deal(initialState(players), players, Object.values(hands)[0].length, hands);
}

function bidAll(s: EngineState, players: PlayerInput[], bids: Record<string, number>) {
  while (s.phase === "bidding") {
    const actor = currentActor(s, players)!;
    s = applyBid(s, players, actor.clerkUserId, bids[actor.clerkUserId]);
  }
  return s;
}

describe("engine", () => {
  it("starts in dealing with seat 1 as dealer and seat 2 bidding first", () => {
    const players = P(3);
    const s0 = initialState(players);
    expect(s0.phase).toBe("dealing");
    expect(currentActor(s0, players)?.clerkUserId).toBe("u1");
    const s1 = deal(s0, players, 2);
    expect(s1.phase).toBe("bidding");
    expect(s1.currentTurnSeat).toBe(2);
    expect(Object.values(s1.hands).every((h) => h.length === 2)).toBe(true);
  });

  it("rejects out-of-turn bids and invalid bids", () => {
    const players = P(3);
    const s = dealt(players, { u1: [5, 10], u2: [15, 20], u3: [25, 30] });
    expect(() => applyBid(s, players, "u1", 10)).toThrow(EngineError);
    expect(() => applyBid(s, players, "u2", -5)).toThrow(EngineError);
    expect(() => applyBid(s, players, "u2", 2.5)).toThrow(EngineError);
  });

  it("reveals bids and starts play once everyone has bid", () => {
    const players = P(3);
    let s = dealt(players, { u1: [5, 10], u2: [15, 20], u3: [25, 30] });
    s = bidAll(s, players, { u1: 0, u2: 20, u3: 50 });
    expect(s.phase).toBe("playing");
    expect(s.bidsRevealed).toBe(true);
    expect(s.currentTurnSeat).toBe(2);
  });

  it("awards a trick to the highest card and lets the winner lead", () => {
    const players = P(3);
    let s = dealt(players, { u1: [5, 30], u2: [15, 20], u3: [25, 10] });
    s = bidAll(s, players, { u1: 0, u2: 0, u3: 0 });
    s = applyPlay(s, players, "u2", 15, 3).state;
    s = applyPlay(s, players, "u3", 25, 3).state;
    const out = applyPlay(s, players, "u1", 5, 3);
    expect(out.trickWinner?.clerk_user_id).toBe("u3");
    expect(out.state.tricksCollected.u3).toBe(45);
    expect(out.state.currentTrick).toEqual([]);
    expect(out.state.currentTurnSeat).toBe(3);
  });

  it("scores bids at the end of a round and moves to scoring", () => {
    const players = P(2);
    let s = dealt(players, { u1: [5, 20], u2: [10, 15] });
    s = bidAll(s, players, { u1: 25, u2: 30 });
    // seat 2 leads
    s = applyPlay(s, players, "u2", 15, 2).state;
    s = applyPlay(s, players, "u1", 20, 2).state; // u1 wins 35
    s = applyPlay(s, players, "u1", 5, 2).state;
    const out = applyPlay(s, players, "u2", 10, 2); // u2 wins 15
    expect(out.roundResults).toBeDefined();
    expect(out.state.phase).toBe("scoring");
    expect(out.state.scores).toEqual({ u1: 25, u2: 0 });
    expect(out.gameFinished).toBe(false);
  });

  it("finishes the game after the last round", () => {
    const players = P(2);
    let s = dealt(players, { u1: [5], u2: [10] });
    s = bidAll(s, players, { u1: 0, u2: 0 });
    s = applyPlay(s, players, "u2", 10, 1).state;
    const out = applyPlay(s, players, "u1", 5, 1);
    expect(out.gameFinished).toBe(true);
    expect(out.state.phase).toBe("finished");
  });

  it("rotates the dealer each round and resets round data", () => {
    const players = P(3);
    let s = dealt(players, { u1: [5], u2: [10], u3: [15] });
    s = bidAll(s, players, { u1: 0, u2: 0, u3: 0 });
    for (const u of ["u2", "u3", "u1"]) s = applyPlay(s, players, u, s.hands[u][0], 3).state;
    expect(s.phase).toBe("scoring");
    const r2 = nextRound(s, players);
    expect(r2.currentRound).toBe(2);
    expect(r2.dealerSeat).toBe(2);
    expect(r2.currentTurnSeat).toBe(2);
    expect(r2.bids).toEqual({ u1: null, u2: null, u3: null });
    expect(r2.scores).toEqual(s.scores);
  });

  it("does not mutate the input state", () => {
    const players = P(2);
    const s = dealt(players, { u1: [5], u2: [10] });
    const copy = JSON.parse(JSON.stringify(s));
    applyBid(s, players, "u2", 10);
    expect(s).toEqual(copy);
  });
});
