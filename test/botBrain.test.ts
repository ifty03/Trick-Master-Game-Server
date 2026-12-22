import { describe, expect, it } from "vitest";
import { botBrain, botView, chanceToMake, type BotView } from "../src/lib/botBrain.js";
import { chooseBid, choosePlay } from "../src/lib/autopilot.js";
import { applyBid, applyPlay, currentActor, deal, initialState, nextRound } from "../src/lib/engine.js";

const { thinkPlay, thinkBid, thinkAnswer, thinkChallenge } = botBrain;

/** Repeatable randomness, so these never fail by luck. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const view = (o: Partial<BotView>): BotView => ({
  level: "hard", n: 3, me: 0, starter: 0, hand: [], unseen: [], handSizes: [], bids: [0, 0, 0], collected: [0, 0, 0],
  scores: [0, 0, 0], trick: [], duels: [], lastRound: false, ...o,
});

const players = ["a", "b", "c", "d"].map((id, i) => ({ clerkUserId: id, username: id, seatOrder: i + 1 }));

describe("bot brain", () => {
  it("sees only what a player at the table could know", () => {
    let s = deal(initialState(players), players, 5);
    const v = botView(s, players, "a", 3);
    expect(v.bids).toBeNull(); // sealed
    expect(v.hand).toEqual([...s.hands.a].sort((x, y) => x - y));
    expect(v.unseen).toHaveLength(15);
    // Swapping who holds what among the others changes nothing for the bot.
    s = { ...s, hands: { ...s.hands, b: s.hands.c, c: s.hands.b } };
    expect(botView(s, players, "a", 3)).toEqual(v);
  });

  it("takes the trick that makes its bid", () => {
    // Last to play, needs 60: the 35 or the 60 both do it, the 5 throws it away.
    const v = view({ hand: [5, 35, 60], unseen: [10, 15, 25, 40], handSizes: [3, 2, 2], bids: [60, 0, 0], trick: [{ seat: 1, card: 30 }, { seat: 2, card: 20 }] });
    expect(thinkPlay(v, seeded(1))).toBeGreaterThan(30);
  });

  it("spoils a rival's bid once its own is safe", () => {
    // My bid is made. Seat 1 needs this trick (40+10) and holds nothing else: take it away.
    const v = view({ hand: [5, 50], unseen: [15, 20], handSizes: [2, 1, 1], bids: [30, 80, 0], collected: [60, 0, 0], trick: [{ seat: 1, card: 40 }, { seat: 2, card: 10 }] });
    // With 5 seat 1 gets 55 and can still reach 80 with the 20; with 50 it can't.
    expect(thinkPlay(v, seeded(2))).toBe(50);
  });

  it("bids more on a strong hand, in fives, and never below zero", () => {
    const deck = Array.from({ length: 40 }, (_, i) => (i + 1) * 5);
    const bidOn = (hand: number[]) =>
      thinkBid(view({ n: 4, hand, unseen: deck.filter((c) => !hand.includes(c)), handSizes: [10, 10, 10, 10], bids: null, collected: [0, 0, 0, 0], scores: [0, 0, 0, 0] }), 1, seeded(3));
    const strong = bidOn(deck.slice(30));
    const weak = bidOn(deck.slice(0, 10));
    expect(strong).toBeGreaterThan(weak);
    expect(weak).toBeGreaterThanOrEqual(0);
    expect(strong % 5).toBe(0);
  });

  it("judges challenges by the odds instead of tossing a coin", () => {
    const base = { hand: [90, 85, 80].sort((a, b) => a - b), unseen: [5, 10, 15, 20, 25, 30], handSizes: [3, 3, 3] };
    expect(chanceToMake(view({ ...base, bids: [200, 0, 0] }), 0, seeded(4))).toBe(1);
    expect(thinkAnswer(view({ ...base, bids: [200, 0, 0] }), 1, seeded(4))).toBe(true);
    expect(thinkAnswer(view({ ...base, bids: [5000, 0, 0] }), 1, seeded(4))).toBe(false);
    expect(thinkChallenge(view({ ...base, bids: [100, 500, 0] }), 1, seeded(4))).toBeGreaterThan(0); // seat 1 can't
    expect(thinkChallenge(view({ ...base, bids: [100, 0, 0], hand: [5, 10, 15], unseen: [80, 85, 90, 95, 100, 105] }), 1, seeded(4))).toBeLessThan(0);
  });

  it("doesn't always open with the same card", () => {
    let s = deal(initialState(players), players, 10, Object.fromEntries(players.map((p, i) => [p.clerkUserId, Array.from({ length: 10 }, (_, k) => (k * 4 + i + 1) * 5)])));
    while (s.phase === "bidding") s = applyBid(s, players, currentActor(s, players)!.clerkUserId, 400);
    const v = botView(s, players, currentActor(s, players)!.clerkUserId, 3);
    const rand = seeded(5);
    expect(new Set(Array.from({ length: 12 }, () => thinkPlay(v, rand))).size).toBeGreaterThan(1);
  });

  // One bot of each level at the same table as two simple players.
  it("plays better at each level: easy < normal < hard", () => {
    const real = Math.random;
    Math.random = seeded(6); // the deals
    try {
      const levels = ["easy", "normal", "hard"] as const;
      const total = { easy: 0, normal: 0, hard: 0 };
      for (let g = 0; g < 48; g++) {
        const levelOf = (id: string) => levels[(players.findIndex((p) => p.clerkUserId === id) + g) % 4];
        let s = initialState(players);
        while (s.phase !== "finished") {
          if (s.phase === "scoring") s = nextRound(s, players);
          s = deal(s, players, 10);
          while (s.phase === "bidding" || s.phase === "playing") {
            const id = currentActor(s, players)!.clerkUserId;
            const level = levelOf(id);
            const v = botView(s, players, id, 2, level);
            if (s.phase === "bidding") s = applyBid(s, players, id, level ? thinkBid(v) : chooseBid(s.hands[id], 4, 10));
            else s = applyPlay(s, players, id, level ? thinkPlay(v) : choosePlay(s.hands[id], s.currentTrick, s.bids[id]! - s.tricksCollected[id]), 2).state;
          }
        }
        for (const p of players) {
          const level = levelOf(p.clerkUserId);
          if (level) total[level] += s.scores[p.clerkUserId];
        }
      }
      expect(total.normal).toBeGreaterThan(total.easy * 1.2);
      expect(total.hard).toBeGreaterThan(total.normal * 1.05);
    } finally {
      Math.random = real;
    }
  }, 60_000);
});
