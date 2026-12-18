// Decisions for a seat whose player is away, has left, or ran out of time.
// Deterministic (no randomness) so it can be unit-tested.
//
// Rules recap: every card is a multiple of 5, the highest card in a trick wins
// it, and the winner collects the sum of the trick's cards. A player scores
// their bid if collected >= bid, otherwise 0.

import type { TrickCard } from "./gameLogic.js";

/**
 * Estimate how many points this hand will collect and bid a conservative share
 * of it (rounded down to a multiple of 5).
 */
export function chooseBid(hand: number[], playerCount: number, cardsPerPlayer: number): number {
  if (!hand.length || playerCount < 2) return 0;
  const deckSize = playerCount * cardsPerPlayer;
  const maxCard = deckSize * 5;
  const mine = new Set(hand);
  const unseen = deckSize - hand.length;
  const opponents = playerCount - 1;

  let expected = 0;
  for (const card of hand) {
    // Cards higher than this one that someone else holds
    let higherElsewhere = 0;
    for (let v = card + 5; v <= maxCard; v += 5) if (!mine.has(v)) higherElsewhere++;
    const pWin = Math.pow(1 - higherElsewhere / Math.max(1, unseen), opponents);
    // If it wins, it collects itself plus (on average) lower cards from the others
    const trickValue = card + opponents * (card / 2);
    expected += pWin * trickValue;
  }

  const bid = Math.floor((expected * 0.7) / 5) * 5;
  return Math.max(0, bid);
}

/**
 * Pick a card to play.
 * - Still needs points: win as cheaply as possible, otherwise throw the lowest.
 * - Bid already made (or bid 0): throw the lowest card.
 * - Leading a trick while still needing points: lead the highest card.
 */
export function choosePlay(hand: number[], currentTrick: TrickCard[], needed: number): number {
  if (!hand.length) throw new Error("Empty hand");
  const asc = [...hand].sort((a, b) => a - b);
  const lowest = asc[0];
  const highest = asc[asc.length - 1];

  if (needed <= 0) return lowest;
  if (!currentTrick.length) return highest;

  const best = Math.max(...currentTrick.map((c) => c.card));
  const cheapestWinner = asc.find((c) => c > best);
  return cheapestWinner ?? lowest;
}
