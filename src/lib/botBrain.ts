// How practice bots think.
//
// A bot looks ahead: it imagines many ways the cards it can't see might be
// dealt, plays the rest of the round out in each, and picks what works best on
// average. Tactics come out of that by themselves: ducking a cheap trick to save
// a high card for a rich one, grabbing exactly what the bid still needs, and
// spoiling a rival who is close to making theirs.
//
// Levels: hard is all of that. Normal looks ahead less, only minds its own bid and
// slips now and then. Easy doesn't look ahead at all and makes plain mistakes.
//
// Bots don't cheat. `botView` gives them only what a person at the table could
// know: their own hand, which cards haven't been seen yet (counting cards, but
// not who holds them), and what's public (bids once revealed, points, the trick).

import type { EngineState } from "./engine.js";
import { getFirstPlayerSeat, type PlayerInput } from "./gameLogic.js";
import { chooseBid, choosePlay } from "./autopilot.js";
import type { BotLevel } from "./bots.js";

type Rand = () => number;

export interface BotView {
  level: BotLevel;
  /** Seats 0..n-1 in turn order. */
  n: number;
  me: number;
  /** Who leads the round's first card. */
  starter: number;
  hand: number[];
  /** Cards the bot hasn't seen, lowest first. Says nothing about who has them. */
  unseen: number[];
  handSizes: number[];
  /** Null until the bids are revealed (bidding is sealed). */
  bids: number[] | null;
  collected: number[];
  /** Total scores from earlier rounds. */
  scores: number[];
  trick: { seat: number; card: number }[];
  /** Accepted duels, as seats. */
  duels: { from: number; to: number }[];
  /** Points a challenge is worth; missing in games under the old duel rule. */
  stake?: number;
  lastRound: boolean;
}

export function botView(s: EngineState, players: PlayerInput[], botId: string, totalRounds: number, level: BotLevel = "hard"): BotView {
  const seats = [...players].sort((a, b) => a.seatOrder - b.seatOrder).map((p) => p.clerkUserId);
  const at = (id: string) => seats.indexOf(id);
  return {
    level,
    n: seats.length,
    me: at(botId),
    starter: getFirstPlayerSeat(s.dealerSeat, players.length) - 1,
    hand: [...(s.hands[botId] ?? [])].sort((a, b) => a - b),
    unseen: seats.filter((id) => id !== botId).flatMap((id) => s.hands[id] ?? []).sort((a, b) => a - b),
    handSizes: seats.map((id) => (s.hands[id] ?? []).length),
    bids: s.bidsRevealed ? seats.map((id) => s.bids[id] ?? 0) : null,
    collected: seats.map((id) => s.tricksCollected[id] ?? 0),
    scores: seats.map((id) => s.scores[id] ?? 0),
    trick: s.currentTrick.map((c) => ({ seat: at(c.clerk_user_id), card: c.card })),
    duels: (s.challenges ?? [])
      .filter((c) => c.status === "accepted")
      .map((c) => ({ from: at(c.challengerId), to: at(c.targetId) })),
    stake: s.challengeStake,
    lastRound: s.currentRound >= totalRounds,
  };
}

/** Bots differ a little: above 1 is careful, below 1 is daring. */
export function cautionOf(botId: string): number {
  let h = 7;
  for (const ch of botId) h = (h * 31 + ch.charCodeAt(0)) % 997;
  return 0.85 + (h % 5) * 0.1; // 0.85 … 1.25
}

// ── Imagining the hidden cards ──

function shuffle(a: number[], rand: Rand) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const x = a[i];
    a[i] = a[j];
    a[j] = x;
  }
}

/**
 * One plausible deal of the unseen cards. Of a few random deals it keeps the one
 * that fits the bids best: somebody who still needs a lot probably holds the cards for it.
 */
function imagineHands(v: BotView, rand: Rand, bids: number[] | null): number[][] {
  const worth = new Map<number, number>();
  if (bids) {
    const top = Math.max(1, v.unseen.length - 1);
    v.unseen.forEach((c, i) => worth.set(c, Math.pow(i / top, v.n - 1) * c * (1 + (v.n - 1) / 2)));
  }
  let best: number[][] = [];
  let bestMisfit = Infinity;
  for (let k = 0; k < (bids ? 3 : 1); k++) {
    const pool = [...v.unseen];
    shuffle(pool, rand);
    const hands: number[][] = [];
    let at = 0;
    let misfit = 0;
    for (let p = 0; p < v.n; p++) {
      if (p === v.me) {
        hands.push([...v.hand]);
        continue;
      }
      const h = pool.slice(at, (at += v.handSizes[p]));
      if (bids) {
        const strength = h.reduce((sum, c) => sum + worth.get(c)!, 0);
        misfit += Math.max(0, bids[p] - v.collected[p] - strength);
      }
      hands.push(h.sort((a, b) => a - b));
    }
    if (misfit < bestMisfit) {
      bestMisfit = misfit;
      best = hands;
    }
  }
  return best;
}

// ── Playing a round out quickly ──

/** A quick, sensible move for the look-ahead. `hand` is lowest first; returns an index. */
function quickMove(hand: number[], best: number, pot: number, last: boolean, needed: number, rand: Rand): number {
  if (needed <= 0) return 0;
  const top = hand.length - 1;
  if (best === 0) return rand() < 0.75 ? top : Math.floor(rand() * hand.length);
  if (hand[top] <= best) return 0;
  let i = 0;
  while (hand[i] <= best) i++;
  if (last) return i; // sure to win: spend as little as possible
  if (pot < best * 1.2 && rand() < 0.35) return 0; // not worth a fight
  return rand() < 0.6 ? top : i + Math.floor(rand() * (top - i + 1));
}

/** Plays every remaining card. `first` is my card for this turn. Returns points collected. */
function playOut(v: BotView, hands: number[][], bids: number[], first: number | null, startSeat: number, rand: Rand): number[] {
  const got = [...v.collected];
  let best = 0;
  let bestSeat = -1;
  let pot = 0;
  let count = v.trick.length;
  for (const c of v.trick) {
    pot += c.card;
    if (c.card > best) {
      best = c.card;
      bestSeat = c.seat;
    }
  }
  let left = hands.reduce((sum, h) => sum + h.length, 0);
  let seat = startSeat;
  while (left > 0) {
    const h = hands[seat];
    const i = first !== null ? h.indexOf(first) : quickMove(h, best, pot, count === v.n - 1, bids[seat] - got[seat], rand);
    first = null;
    const card = h[i];
    h.splice(i, 1);
    left--;
    pot += card;
    if (card > best) {
      best = card;
      bestSeat = seat;
    }
    if (++count === v.n) {
      got[bestSeat] += pot;
      seat = bestSeat;
      best = pot = count = 0;
    } else {
      seat = (seat + 1) % v.n;
    }
  }
  return got;
}

/** How good a finished round is for me: my points, what the others got, and the win in the last round. */
function valueOf(v: BotView, bids: number[], got: number[]): number {
  const made = (p: number) => got[p] >= bids[p];
  const pts = bids.map((b, p) => (made(p) ? b : 0));
  for (const d of v.duels) {
    if (v.stake) {
      pts[d.from] += made(d.to) ? -v.stake : v.stake;
      continue;
    }
    pts[d.to] += made(d.to) ? bids[d.to] : -bids[d.to];
    pts[d.from] += made(d.to) ? -bids[d.from] : bids[d.to];
  }
  if (v.level === "normal") return pts[v.me]; // only minds its own bid
  let others = 0;
  let rival = -Infinity;
  for (let p = 0; p < v.n; p++) {
    if (p === v.me) continue;
    others += pts[p];
    rival = Math.max(rival, v.scores[p] + pts[p]);
  }
  let value = pts[v.me] - (0.5 * others) / (v.n - 1);
  if (v.lastRound && v.scores[v.me] + pts[v.me] > rival) value += 0.5 * (others / (v.n - 1) + bids[v.me]);
  return value;
}

// ── Decisions ──

/** How often a normal bot plays without thinking, and an easy one plays any card. */
const NORMAL_SLIP = 0.3;
const EASY_SLIP = 0.3;
/** Imagined deals a normal bot weighs per move (a hard one does many more). */
const NORMAL_RUNS = 10;

const anyOf = <T>(a: T[], rand: Rand) => a[Math.floor(rand() * a.length)];
const simplePlay = (v: BotView) =>
  choosePlay(v.hand, v.trick.map((c) => ({ clerk_user_id: "", username: "", seat_order: c.seat, card: c.card })), (v.bids?.[v.me] ?? 0) - v.collected[v.me]);

/** Card plays simulated per decision: keeps a bot's turn to a few milliseconds. */
const WORK = 60_000;
const runsFor = (cardsLeft: number, options: number) =>
  Math.max(12, Math.min(150, Math.floor(WORK / Math.max(1, cardsLeft * options))));

export function thinkPlay(v: BotView, rand: Rand = Math.random): number {
  if (!v.hand.length) throw new Error("Empty hand");
  if (v.hand.length === 1 || !v.bids) return v.hand[0];
  if (v.level === "easy") return rand() < EASY_SLIP ? anyOf(v.hand, rand) : simplePlay(v);
  if (v.level === "normal" && rand() < NORMAL_SLIP) return simplePlay(v);
  const best = Math.max(0, ...v.trick.map((c) => c.card));
  // Every card that takes the lead, plus the few cheapest ones to throw away.
  const options = v.hand.filter((c, i) => c > best || i < 3);
  if (options.length === 1) return options[0];

  const totals = options.map(() => 0);
  const runs = v.level === "normal" ? NORMAL_RUNS : runsFor(v.unseen.length + v.hand.length, options.length);
  for (let r = 0; r < runs; r++) {
    // The same imagined deal for every option, so the comparison is fair.
    const hands = imagineHands(v, rand, v.bids);
    options.forEach((card, i) => {
      const got = playOut(v, hands.map((h) => [...h]), v.bids!, card, v.me, rand);
      totals[i] += valueOf(v, v.bids!, got);
    });
  }
  // Among moves that are about equally good, any will do: that keeps a bot hard to read.
  const top = Math.max(...totals);
  const slack = 0.02 * Math.max(50, v.bids[v.me]) * runs;
  const good = options.filter((_, i) => totals[i] >= top - slack);
  return anyOf(good, rand);
}

/**
 * Real play is better than the look-ahead's quick moves, so bids are made more
 * often than it says (about this much, measured over bot matches).
 */
const PLAY_EDGE = 0.1;
/** How much a missed bid scares a bot. Below 1 because of that same edge. */
const BID_FEAR = 0.6;

/** Chance (0..1) that `seat` collects its bid, as far as this bot can tell. Only once bids are open. */
export function chanceToMake(v: BotView, seat: number, rand: Rand = Math.random): number {
  const bids = v.bids!;
  const runs = 80;
  let made = 0;
  for (let r = 0; r < runs; r++) {
    const got = playOut(v, imagineHands(v, rand, bids), bids, null, v.starter, rand);
    if (got[seat] >= bids[seat]) made++;
  }
  return Math.min(1, made / runs + PLAY_EDGE);
}

/** The bid worth the most on average: bigger pays more but is made less often. */
export function thinkBid(v: BotView, caution = 1, rand: Rand = Math.random): number {
  const cards = v.hand.length;
  if (!cards || v.n < 2) return 0;
  // Easy bots misjudge their hand, either way.
  if (v.level === "easy") return Math.round((chooseBid(v.hand, v.n, cards) * (0.7 + 0.8 * rand())) / 5) * 5;
  if (v.level === "normal") caution += 0.6; // plays less well, so bids less
  const guess = chooseBid(v.hand, v.n, cards) / 0.7;
  const options = [0.4, 0.55, 0.7, 0.85, 1, 1.15, 1.3, 1.5].map((f) => f * guess * (0.96 + 0.08 * rand()));
  const made = options.map(() => 0);
  const runs = runsFor(v.n * cards, options.length);
  for (let r = 0; r < runs; r++) {
    const hands = imagineHands(v, rand, null);
    // Bids are sealed: guess what each imagined hand would bid.
    const bids = hands.map((h) => chooseBid(h, v.n, cards));
    options.forEach((bid, i) => {
      bids[v.me] = bid;
      if (playOut(v, hands.map((h) => [...h]), bids, null, v.starter, rand)[v.me] >= bid) made[i]++;
    });
  }
  let best = 0;
  let bestWorth = 0;
  options.forEach((bid, i) => {
    const worth = bid * Math.pow(made[i] / runs, BID_FEAR * caution);
    if (worth > bestWorth) {
      bestWorth = worth;
      best = bid;
    }
  });
  return Math.max(0, Math.round(best / 5) * 5);
}

/** Take a duel? Making it doubles the bid, missing it loses the bid. */
export function thinkAnswer(v: BotView, caution = 1, rand: Rand = Math.random): boolean {
  if (!v.bids) return false;
  if (v.level === "easy") return rand() < 0.65; // takes a chance
  return chanceToMake(v, v.me, rand) > 0.5 + 0.1 * (caution - 1) + 0.08 * (rand() - 0.5);
}

/** What challenging `target` is worth on average (above 0 is a good bet). */
export function thinkChallenge(v: BotView, target: number, rand: Rand = Math.random): number {
  if (!v.bids) return -1;
  if (v.level === "easy") return rand() < 0.25 ? 1 : -1; // now and then, for fun
  const p = chanceToMake(v, target, rand);
  if (v.stake) return v.stake * (1 - 2 * p);
  return (1 - p) * v.bids[target] - p * v.bids[v.me];
}

/** Grouped so tests can stand in for a decision. */
export const botBrain = { thinkPlay, thinkBid, thinkAnswer, thinkChallenge };
