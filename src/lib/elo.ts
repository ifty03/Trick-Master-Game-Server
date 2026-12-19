// Crown Rating: Elo for games with more than two players. Every pair of human
// players at the table is a small head-to-head: finishing above someone is a win
// against them, the same rank is a draw. The pair results are added up and scaled
// so a big table moves ratings about as much as a duel does.

export const START_RATING = 1000;
export const MIN_RATING = 100;
/** Games before a rating counts as settled. Until then it moves faster. */
export const PROVISIONAL_GAMES = 5;
/** After this many games in a day against the same person, gains from beating them shrink. */
export const SAME_OPPONENT_DAILY = 3;

const K_SETTLED = 32;
const K_PROVISIONAL = 64;

export type Tier = "sipahi" | "sardar" | "subahdar" | "nawab" | "badshah";

export function tierOf(rating: number): Tier {
  if (rating >= 1600) return "badshah";
  if (rating >= 1400) return "nawab";
  if (rating >= 1200) return "subahdar";
  if (rating >= 1000) return "sardar";
  return "sipahi";
}

export interface EloPlayer {
  id: string;
  rating: number;
  /** Rated games played before this one. */
  games: number;
  /** 1 = first. Equal ranks are a draw. */
  rank: number;
}

/** Chance that a player rated `a` finishes above one rated `b`. */
export const expected = (a: number, b: number) => 1 / (1 + 10 ** ((b - a) / 400));

/**
 * Rating change for each player. `timesToday(a, b)` is how many rated games
 * a and b already played together in the last day (for the farming guard).
 */
export function ratingChanges(players: EloPlayer[], timesToday: (a: string, b: string) => number = () => 0): Map<string, number> {
  const out = new Map<string, number>();
  const n = players.length;
  if (n < 2) return out;
  for (const p of players) {
    const k = (p.games < PROVISIONAL_GAMES ? K_PROVISIONAL : K_SETTLED) / (n - 1);
    let change = 0;
    for (const q of players) {
      if (q === p) continue;
      const score = p.rank < q.rank ? 1 : p.rank === q.rank ? 0.5 : 0;
      let term = k * (score - expected(p.rating, q.rating));
      // A settled player's result against a newcomer (whose rating is still a guess) counts half.
      if (p.games >= PROVISIONAL_GAMES && q.games < PROVISIONAL_GAMES) term *= 0.5;
      // Playing the same person over and over: each extra game today halves what you gain from them.
      const extra = timesToday(p.id, q.id) - SAME_OPPONENT_DAILY + 1;
      if (term > 0 && extra > 0) term *= 0.5 ** extra;
      change += term;
    }
    const rounded = Math.round(change);
    out.set(p.id, Math.max(MIN_RATING, p.rating + rounded) - p.rating);
  }
  return out;
}
