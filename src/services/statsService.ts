// A player's lifetime stats, worked out from their finished games (GameHistory).
// Games against bots count separately as practice and stay out of the real numbers.
import { GameHistory } from "../models/GameHistory.js";
import { isBotId } from "../lib/bots.js";

interface Duel {
  role: "challenger" | "target";
  won: boolean;
  delta: number;
}

export interface PlayerStats {
  games: number;
  practiceGames: number;
  wins: number;
  winPercent: number | null;
  podiums: number;
  lastPlaces: number;
  bestScore: number | null;
  averageScore: number | null;
  averageFinish: number | null;
  rounds: number;
  bidsMade: number;
  bidPercent: number | null;
  /** Longest run of rounds in a row where you made your bid (across games, oldest first). */
  bestBidStreak: number;
  /** Your current run, from your latest round backwards. */
  currentBidStreak: number;
  zeroBidsMade: number;
  biggestBidMade: number | null;
  duelsWon: number;
  duelsLost: number;
  duelPoints: number;
  /** Times you were the 🐔: challenged and missed (or, in old games, declined). */
  chickens: number;
  /** Roast hits you took, by type (slap, punch, chappal, tomato, egg). */
  roastTaken: Record<string, number>;
  /** The person you've played the most games with. */
  rival: { id: string; name: string; games: number; yourWins: number; theirWins: number } | null;
}

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null);

export async function playerStats(userId: string): Promise<PlayerStats> {
  const games = await GameHistory.find({ "players.clerkUserId": userId }).sort({ completedAt: 1 }).lean();

  const s: PlayerStats = {
    games: 0, practiceGames: 0, wins: 0, winPercent: null, podiums: 0, lastPlaces: 0,
    bestScore: null, averageScore: null, averageFinish: null,
    rounds: 0, bidsMade: 0, bidPercent: null, bestBidStreak: 0, currentBidStreak: 0, zeroBidsMade: 0, biggestBidMade: null,
    duelsWon: 0, duelsLost: 0, duelPoints: 0, chickens: 0, roastTaken: {}, rival: null,
  };
  let scoreSum = 0;
  let rankSum = 0;
  let streak = 0;
  const together = new Map<string, { name: string; games: number; yourWins: number; theirWins: number }>();

  for (const g of games) {
    if (g.players.some((p) => isBotId(p.clerkUserId))) {
      s.practiceGames++;
      continue;
    }
    const me = g.players.find((p) => p.clerkUserId === userId);
    if (!me) continue;
    s.games++;
    scoreSum += me.finalScore;
    rankSum += me.rank;
    if (me.rank === 1) s.wins++;
    if (me.rank <= 3) s.podiums++;
    if (g.players.length > 1 && me.rank === Math.max(...g.players.map((p) => p.rank))) s.lastPlaces++;
    s.bestScore = Math.max(s.bestScore ?? -Infinity, me.finalScore);

    for (const p of g.players) {
      if (p.clerkUserId === userId) continue;
      const t = together.get(p.clerkUserId) ?? { name: p.username, games: 0, yourWins: 0, theirWins: 0 };
      t.name = p.username;
      t.games++;
      if (me.rank < p.rank) t.yourWins++;
      else if (p.rank < me.rank) t.theirWins++;
      together.set(p.clerkUserId, t);
    }

    const rounds = [...(g.rounds ?? [])].sort((a, b) => a.roundNumber - b.roundNumber);
    for (const r of rounds) {
      const mine = r.playerResults.find((x) => x.clerkUserId === userId);
      if (!mine) continue;
      s.rounds++;
      const made = mine.collected >= mine.bid;
      if (made) {
        s.bidsMade++;
        if (mine.bid === 0) s.zeroBidsMade++;
        s.biggestBidMade = Math.max(s.biggestBidMade ?? 0, mine.bid);
        streak++;
        s.bestBidStreak = Math.max(s.bestBidStreak, streak);
      } else {
        streak = 0;
      }
      for (const d of (mine.duels ?? []) as Duel[]) {
        // Being challenged costs and wins nothing (delta 0): only your own challenges count.
        if (d.role === "target" && d.delta === 0) continue;
        if (d.won) s.duelsWon++;
        else s.duelsLost++;
        s.duelPoints += d.delta ?? 0;
      }
    }

    const roast = ((g.roastStats ?? {}) as Record<string, Record<string, number>>)[userId] ?? {};
    for (const [k, n] of Object.entries(roast)) {
      if (k === "chicken") s.chickens += n;
      else s.roastTaken[k] = (s.roastTaken[k] ?? 0) + n;
    }
  }

  s.currentBidStreak = streak;
  s.winPercent = pct(s.wins, s.games);
  s.bidPercent = pct(s.bidsMade, s.rounds);
  s.averageScore = s.games ? Math.round(scoreSum / s.games) : null;
  s.averageFinish = s.games ? Math.round((rankSum / s.games) * 10) / 10 : null;
  let rival: PlayerStats["rival"] = null;
  for (const [id, t] of together) if (!rival || t.games > rival.games) rival = { id, ...t };
  s.rival = rival && rival.games >= 2 ? rival : null;
  return s;
}
