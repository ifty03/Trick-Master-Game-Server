export type GamePhase = "dealing" | "bidding" | "playing" | "scoring" | "finished";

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

export function calculateRoundResults(
  players: PlayerInput[],
  bids: Record<string, number | null>,
  tricksCollected: Record<string, number>
) {
  return players.map((player) => {
    const bid = bids[player.clerkUserId] ?? 0;
    const collected = tricksCollected[player.clerkUserId] ?? 0;
    const pointsEarned = collected >= bid ? bid : 0;

    return {
      clerk_user_id: player.clerkUserId,
      username: player.username,
      bid,
      collected,
      points_earned: pointsEarned,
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
