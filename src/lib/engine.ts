// Pure game rules. No database, no sockets: every function takes plain data and
// returns plain data, so the whole turn engine can be unit-tested.
//
// Seats are always contiguous 1..N for the life of a game. Players are never
// removed mid-game: a player who leaves keeps their seat and the autopilot plays
// it, so hand sizes, turn order and trick counts never change under us.

import {
  allBidsSubmitted,
  calculateRoundResults,
  calculateTrickPoints,
  challengeStakeFor,
  dealCards,
  determineTrickWinner,
  generateDeck,
  getDealerForRound,
  getFirstPlayerSeat,
  getNextBidderSeat,
  getNextSeat,
  type Challenge,
  type GamePhase,
  type PlayerInput,
  type TrickCard,
} from "./gameLogic.js";

export class EngineError extends Error {}

export interface EngineState {
  phase: GamePhase;
  currentRound: number;
  dealerSeat: number;
  currentTurnSeat: number;
  hands: Record<string, number[]>;
  bids: Record<string, number | null>;
  bidsRevealed: boolean;
  tricksCollected: Record<string, number>;
  currentTrick: TrickCard[];
  scores: Record<string, number>;
  /** This round's challenges (duels). */
  challenges?: Challenge[];
  /** Points a challenge wins or loses. Missing in games started under the old duel rule. */
  challengeStake?: number;
  /** Who each player challenged last round: they must pick someone else now. */
  lastChallenged?: Record<string, string>;
  /** The trick just completed, so apps can animate it without seeing other hands. */
  lastTrick?: TrickCard[];
}

export interface RoundResult {
  clerk_user_id: string;
  username: string;
  bid: number;
  collected: number;
  points_earned: number;
  duels?: import("./gameLogic.js").DuelResult[];
}

/** After the bids are revealed, players have this long to throw challenges. */
export const CHALLENGE_WINDOW_MS = 15_000;
/** A challenged player has this long to accept or decline. */
export const CHALLENGE_REPLY_MS = 10_000;

export interface PlayOutcome {
  state: EngineState;
  /** Set when this card completed a trick. */
  trickWinner?: TrickCard;
  /** Set when this card ended the round. */
  roundResults?: RoundResult[];
  gameFinished: boolean;
}

function sorted(players: PlayerInput[]) {
  return [...players].sort((a, b) => a.seatOrder - b.seatOrder);
}

function clone(s: EngineState): EngineState {
  return {
    ...s,
    hands: Object.fromEntries(Object.entries(s.hands ?? {}).map(([k, v]) => [k, [...v]])),
    bids: { ...(s.bids ?? {}) },
    tricksCollected: { ...(s.tricksCollected ?? {}) },
    currentTrick: [...(s.currentTrick ?? [])],
    scores: { ...(s.scores ?? {}) },
    challenges: (s.challenges ?? []).map((c) => ({ ...c })),
    lastTrick: [...(s.lastTrick ?? [])],
  };
}

function emptyMaps(players: PlayerInput[]) {
  const bids: Record<string, null> = {};
  const tricks: Record<string, number> = {};
  players.forEach((p) => {
    bids[p.clerkUserId] = null;
    tricks[p.clerkUserId] = 0;
  });
  return { bids, tricks };
}

export function initialState(players: PlayerInput[], cardsPerPlayer?: number): EngineState {
  const dealerSeat = getDealerForRound(1, players.length);
  const { bids, tricks } = emptyMaps(players);
  const scores: Record<string, number> = {};
  players.forEach((p) => (scores[p.clerkUserId] = 0));
  return {
    phase: "dealing",
    currentRound: 1,
    dealerSeat,
    currentTurnSeat: dealerSeat,
    hands: {},
    bids,
    bidsRevealed: false,
    tricksCollected: tricks,
    currentTrick: [],
    scores,
    ...(cardsPerPlayer ? { challengeStake: challengeStakeFor(players.length, cardsPerPlayer), lastChallenged: {} } : {}),
  };
}

export function seatOf(players: PlayerInput[], userId: string): number | undefined {
  return players.find((p) => p.clerkUserId === userId)?.seatOrder;
}

export function playerAtSeat(players: PlayerInput[], seat: number): PlayerInput | undefined {
  return players.find((p) => p.seatOrder === seat);
}

export function deal(
  prev: EngineState,
  players: PlayerInput[],
  cardsPerPlayer: number,
  hands?: Record<string, number[]>
): EngineState {
  if (prev.phase !== "dealing") throw new EngineError("Not in dealing phase");
  const s = clone(prev);
  s.hands = hands ?? dealCards(generateDeck(players.length * cardsPerPlayer), players, cardsPerPlayer);
  s.phase = "bidding";
  s.currentTurnSeat = getFirstPlayerSeat(s.dealerSeat, players.length);
  return s;
}

export function applyBid(
  prev: EngineState,
  players: PlayerInput[],
  userId: string,
  bid: number,
  opts: { challengeMode?: boolean } = {}
): EngineState {
  if (!Number.isFinite(bid) || !Number.isInteger(bid) || bid < 0) {
    throw new EngineError("Bid must be a non-negative whole number");
  }
  if (prev.phase !== "bidding") throw new EngineError("Not in bidding phase");
  const mySeat = seatOf(players, userId);
  if (mySeat === undefined) throw new EngineError("You are not in this game");
  if (prev.currentTurnSeat !== mySeat) throw new EngineError("Not your turn to bid");

  const s = clone(prev);
  s.bids[userId] = bid;
  if (allBidsSubmitted(s.bids, players)) {
    s.bidsRevealed = true;
    // Challenge mode: a short window to throw duels before the first card,
    // but only if somebody bid more than 0 (a 0 bid can't be challenged).
    const anyChallengeable = players.some((p) => (s.bids[p.clerkUserId] ?? 0) > 0);
    s.phase = opts.challengeMode && players.length >= 2 && anyChallengeable ? "challenge" : "playing";
    s.challenges = [];
    s.currentTurnSeat = getFirstPlayerSeat(s.dealerSeat, players.length);
  } else {
    const next = getNextBidderSeat(s.bids, players, mySeat);
    if (next) s.currentTurnSeat = next;
  }
  return s;
}

// ── Challenges ─────────────────────────────────────────────────────────────

/**
 * Throw a challenge. Limits: one sent and one received per player per round,
 * nobody challenges themselves, a 0 bid can't be challenged, and nobody picks
 * the same player two rounds in a row (unless there are only two players).
 * It counts at once; without a stake (old rule) the target answers first.
 * `canBeChallenged` lets the caller rule out players who are away.
 */
export function issueChallenge(
  prev: EngineState,
  players: PlayerInput[],
  challengerId: string,
  targetId: string,
  now: number,
  canBeChallenged: (userId: string) => boolean = () => true
): EngineState {
  if (prev.phase !== "challenge") throw new EngineError("Challenges are closed");
  if (!players.some((p) => p.clerkUserId === challengerId)) throw new EngineError("You are not in this game");
  const target = players.find((p) => p.clerkUserId === targetId);
  if (!target) throw new EngineError("That player is not in this game");
  if (challengerId === targetId) throw new EngineError("You can't challenge yourself");
  if ((prev.bids[targetId] ?? 0) <= 0) throw new EngineError(`${target.username} bid 0 and can't be challenged`);
  if (!canBeChallenged(targetId)) throw new EngineError(`${target.username} is away and can't be challenged`);
  const live = (prev.challenges ?? []).filter((c) => c.status !== "expired");
  if (live.some((c) => c.challengerId === challengerId)) throw new EngineError("You already threw a challenge this round");
  if (live.some((c) => c.targetId === targetId)) throw new EngineError(`${target.username} has already been challenged`);

  if (prev.challengeStake && players.length > 2 && prev.lastChallenged?.[challengerId] === targetId) {
    throw new EngineError(`You challenged ${target.username} last round. Pick someone else`);
  }

  const s = clone(prev);
  if (prev.challengeStake) {
    s.challenges!.push({ challengerId, targetId, status: "accepted", createdAt: now, expiresAt: now });
    return s;
  }
  s.challenges!.push({ challengerId, targetId, status: "pending", createdAt: now, expiresAt: now + CHALLENGE_REPLY_MS });
  return s;
}

/** The target accepts or declines. Too late once the reply time is over. */
export function respondChallenge(prev: EngineState, targetId: string, accept: boolean, now: number): EngineState {
  if (prev.phase !== "challenge") throw new EngineError("Challenges are closed");
  const i = (prev.challenges ?? []).findIndex((c) => c.targetId === targetId && c.status === "pending");
  if (i < 0) throw new EngineError("No challenge to answer");
  if (now > prev.challenges![i].expiresAt) throw new EngineError("Too late: the challenge expired");
  const s = clone(prev);
  s.challenges![i].status = accept ? "accepted" : "declined";
  return s;
}

/** Any challenge nobody answered in time lapses. */
export function expireChallenges(prev: EngineState, now: number): EngineState {
  const s = clone(prev);
  for (const c of s.challenges ?? []) if (c.status === "pending" && now >= c.expiresAt) c.status = "expired";
  return s;
}

export function pendingChallenges(s: EngineState) {
  return (s.challenges ?? []).filter((c) => c.status === "pending");
}

/** Close the challenge window and lead the first card. */
export function startPlay(prev: EngineState, players: PlayerInput[]): EngineState {
  if (prev.phase !== "challenge") throw new EngineError("Not in the challenge window");
  const s = clone(prev);
  for (const c of s.challenges ?? []) if (c.status === "pending") c.status = "expired";
  s.phase = "playing";
  s.currentTurnSeat = getFirstPlayerSeat(s.dealerSeat, players.length);
  return s;
}

export function applyPlay(
  prev: EngineState,
  players: PlayerInput[],
  userId: string,
  card: number,
  totalRounds: number
): PlayOutcome {
  if (prev.phase !== "playing") throw new EngineError("Not in playing phase");
  const me = players.find((p) => p.clerkUserId === userId);
  if (!me) throw new EngineError("You are not in this game");
  if (prev.currentTurnSeat !== me.seatOrder) throw new EngineError("Not your turn");
  const myHand = prev.hands[userId] ?? [];
  if (!myHand.includes(card)) throw new EngineError("Card not in your hand");

  const s = clone(prev);
  s.hands[userId] = myHand.filter((c) => c !== card);
  s.currentTrick.push({
    clerk_user_id: userId,
    username: me.username,
    seat_order: me.seatOrder,
    card,
  });

  if (s.currentTrick.length < players.length) {
    s.currentTurnSeat = getNextSeat(me.seatOrder, players.length);
    return { state: s, gameFinished: false };
  }

  // Trick complete
  const winner = determineTrickWinner(s.currentTrick);
  s.lastTrick = [...s.currentTrick];
  s.tricksCollected[winner.clerk_user_id] =
    (s.tricksCollected[winner.clerk_user_id] ?? 0) + calculateTrickPoints(s.currentTrick);
  s.currentTrick = [];
  s.currentTurnSeat = winner.seat_order;

  const roundOver = players.every((p) => (s.hands[p.clerkUserId] ?? []).length === 0);
  if (!roundOver) return { state: s, trickWinner: winner, gameFinished: false };

  const roundResults = calculateRoundResults(players, s.bids, s.tricksCollected, s.challenges ?? [], s.challengeStake);
  roundResults.forEach((r) => {
    s.scores[r.clerk_user_id] = (s.scores[r.clerk_user_id] ?? 0) + r.points_earned;
  });
  const gameFinished = s.currentRound >= totalRounds;
  s.phase = gameFinished ? "finished" : "scoring";
  return { state: s, trickWinner: winner, roundResults, gameFinished };
}

/** Players who were challenged and did miss: they are the 🐔 until the next results. */
export function caughtOut(s: EngineState, results: RoundResult[]): { id: string; by: string }[] {
  if (!s.challengeStake) return [];
  return results.flatMap((r) => (r.duels ?? []).filter((d) => d.role === "target" && !d.won).map((d) => ({ id: r.clerk_user_id, by: d.opponentId })));
}

export function nextRound(prev: EngineState, players: PlayerInput[]): EngineState {
  if (prev.phase !== "scoring") throw new EngineError("Game is not in scoring phase");
  const s = clone(prev);
  const { bids, tricks } = emptyMaps(players);
  s.currentRound = prev.currentRound + 1;
  s.dealerSeat = getDealerForRound(s.currentRound, players.length);
  s.currentTurnSeat = s.dealerSeat;
  s.phase = "dealing";
  s.hands = {};
  s.bids = bids;
  s.bidsRevealed = false;
  s.tricksCollected = tricks;
  s.currentTrick = [];
  if (s.challengeStake) s.lastChallenged = Object.fromEntries((prev.challenges ?? []).map((c) => [c.challengerId, c.targetId]));
  s.challenges = [];
  s.lastTrick = [];
  return s;
}

/** The player who must act now, or undefined in phases nobody "owns". */
export function currentActor(s: EngineState, players: PlayerInput[]): PlayerInput | undefined {
  if (s.phase === "dealing") return playerAtSeat(players, s.dealerSeat);
  if (s.phase === "bidding" || s.phase === "playing") return playerAtSeat(players, s.currentTurnSeat);
  return undefined;
}

export { sorted as sortPlayers };
