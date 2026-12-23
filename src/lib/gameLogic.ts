export type GamePhase = "dealing" | "bidding" | "challenge" | "playing" | "scoring" | "finished";

/**
 * A challenge: the challenger bets the target will NOT make their bid. It counts
 * at once ("accepted"); only games from before the stake rule still ask the
 * target to accept or decline.
 */
export interface Challenge {
  challengerId: string;
  targetId: string;
  status: "pending" | "accepted" | "declined" | "expired";
  /** ms since epoch */
  createdAt: number;
  /** The target must answer before this (ms since epoch). */
  expiresAt: number;
}

export interface DuelResult {
  role: "challenger" | "target";
  opponentId: string;
  opponentName: string;
  /** Did this player win the duel? */
  won: boolean;
  /** Points this duel added to (or took from) the normal result. */
  delta: number;
}

export interface PlayerInput {
  clerkUserId: string;
  username: string;
  seatOrder: number;
}

export interface TrickCard {
  clerk_user_id: string;
  username: string;
  seat_order: number;
  card: number;
}

export function generateDeck(totalCards: number): number[] {
  const deck: number[] = [];
  for (let i = 1; i <= totalCards; i++) {
    deck.push(i * 5);
  }
  return deck;
}

export function shuffleDeck<T>(items: T[]): T[] {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

export function dealCards(
  deck: number[],
  players: PlayerInput[],
  cardsPerPlayer: number
): Record<string, number[]> {
  const shuffled = shuffleDeck(deck);
  const sorted = [...players].sort((a, b) => a.seatOrder - b.seatOrder);
  const hands: Record<string, number[]> = {};

  sorted.forEach((player, index) => {
    hands[player.clerkUserId] = shuffled
      .slice(index * cardsPerPlayer, (index + 1) * cardsPerPlayer)
      .sort((a, b) => a - b);
  });

  return hands;
}

export function shuffledSeatOrders(count: number): number[] {
  return shuffleDeck(Array.from({ length: count }, (_, i) => i + 1));
}

export function getNextSeat(currentSeat: number, totalPlayers: number): number {
  return (currentSeat % totalPlayers) + 1;
}

export function getDealerForRound(round: number, totalPlayers: number): number {
  return ((round - 1) % totalPlayers) + 1;
}

export function getFirstPlayerSeat(dealerSeat: number, totalPlayers: number): number {
  return getNextSeat(dealerSeat, totalPlayers);
}

export function getNextBidderSeat(
  bids: Record<string, number | null>,
  players: PlayerInput[],
  startAfterSeat: number
): number | null {
  const sorted = [...players].sort((a, b) => a.seatOrder - b.seatOrder);
  const startIndex = sorted.findIndex((p) => p.seatOrder === startAfterSeat);

  for (let offset = 1; offset <= sorted.length; offset++) {
    const player = sorted[(startIndex + offset) % sorted.length];
    if (bids[player.clerkUserId] === null || bids[player.clerkUserId] === undefined) {
      return player.seatOrder;
    }
  }

  return null;
}

export function determineTrickWinner(trick: TrickCard[]): TrickCard {
  return trick.reduce((highest, card) => (card.card > highest.card ? card : highest));
}

export function calculateTrickPoints(trick: TrickCard[]): number {
  return trick.reduce((sum, card) => sum + card.card, 0);
}

/**
 * What a challenge is worth: right +stake, wrong −stake. Smaller at small tables,
 * so it stays about a tenth or less of what a player collects in a round.
 */
export function challengeStakeFor(playerCount: number, cardsPerPlayer: number): number {
  const deck = playerCount * cardsPerPlayer;
  const share = (5 * deck * (deck + 1)) / 2 / playerCount;
  return share >= 600 ? 100 : share >= 300 ? 50 : 25;
}

/**
 * Round points. Normally you score your bid if you made it, else 0.
 *
 * With a stake, a challenge moves only the challenger's score: +stake if the
 * target missed, −stake if they made it. The target never gains or loses by it.
 *
 * Without one (games started under the old rule), each accepted duel adds
 * (C = challenger, T = target, b = bid):
 *
 *   T makes:  T gets 2 × T.b  (+T.b on top)   C loses C.b  (C: 0 if made, −C.b if missed)
 *   T misses: T gets −T.b     (−T.b)          C gains T.b  (C: C.b + T.b if made, T.b if missed)
 *
 * A player in two duels (one sent, one received) gets both adjustments.
 */
export function calculateRoundResults(
  players: PlayerInput[],
  bids: Record<string, number | null>,
  tricksCollected: Record<string, number>,
  challenges: Challenge[] = [],
  stake?: number | null
) {
  const made = (uid: string) => (tricksCollected[uid] ?? 0) >= (bids[uid] ?? 0);
  const nameOf = (uid: string) => players.find((p) => p.clerkUserId === uid)?.username ?? "Player";
  const accepted = challenges.filter((c) => c.status === "accepted");

  return players.map((player) => {
    const uid = player.clerkUserId;
    const bid = bids[uid] ?? 0;
    const collected = tricksCollected[uid] ?? 0;
    const duels: DuelResult[] = [];

    for (const c of accepted) {
      const tBid = bids[c.targetId] ?? 0;
      const targetMade = made(c.targetId);
      if (c.targetId === uid) {
        duels.push({ role: "target", opponentId: c.challengerId, opponentName: nameOf(c.challengerId), won: targetMade, delta: stake ? 0 : targetMade ? tBid : -tBid });
      } else if (c.challengerId === uid) {
        duels.push({ role: "challenger", opponentId: c.targetId, opponentName: nameOf(c.targetId), won: !targetMade, delta: stake ? (targetMade ? -stake : stake) : targetMade ? -bid : tBid });
      }
    }

    const base = made(uid) ? bid : 0;
    return {
      clerk_user_id: uid,
      username: player.username,
      bid,
      collected,
      points_earned: base + duels.reduce((sum, d) => sum + d.delta, 0),
      ...(duels.length ? { duels } : {}),
    };
  });
}

export function allBidsSubmitted(
  bids: Record<string, number | null>,
  players: PlayerInput[]
): boolean {
  return players.every(
    (p) => bids[p.clerkUserId] !== undefined && bids[p.clerkUserId] !== null
  );
}

export function allCardsPlayed(trick: TrickCard[], totalPlayers: number): boolean {
  return trick.length === totalPlayers;
}

export function generateShortId(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let id = "";
  for (let i = 0; i < 6; i++) {
    id += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return id;
}
