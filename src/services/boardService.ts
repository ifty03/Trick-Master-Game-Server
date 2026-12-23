// Leaderboards: one board per category (Crown Rating, bid accuracy, best streak,
// duels, and the 🐔 hall of shame), for three groups of players:
//   friends: you and your friends, all time
//   week:    everyone, since Monday 00:00 (Bangladesh time)
//   all:     everyone, all time
// Players who chose to stay off public boards appear only to their friends.
// Only real games count (no bots): the same rule as the personal stats.
import { GameHistory } from "../models/GameHistory.js";
import { Profile } from "../models/Profile.js";
import { Rating } from "../models/Rating.js";
import { RatingEvent } from "../models/RatingEvent.js";
import { isBotId } from "../lib/bots.js";
import { PROVISIONAL_GAMES, tierOf } from "../lib/elo.js";
import { friendIds } from "./friendService.js";

export type Scope = "friends" | "week" | "all";
export type Category = "crown" | "bids" | "streak" | "duels" | "chicken";
export const SCOPES: Scope[] = ["friends", "week", "all"];
export const CATEGORIES: Category[] = ["crown", "bids", "streak", "duels", "chicken"];

/** Rounds you need before your bid accuracy is ranked. */
export const MIN_ROUNDS = { all: 30, friends: 30, week: 10 } as const;
const TOP = 50;
const CACHE_MS = 60_000;
/** Bangladesh is UTC+6 all year. */
const WEEK_TZ_OFFSET_MS = 6 * 60 * 60_000;

/** Monday 00:00 this week, Bangladesh time. */
export function weekStart(now = Date.now()): Date {
  const local = new Date(now + WEEK_TZ_OFFSET_MS);
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  const mondayLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - daysSinceMonday);
  return new Date(mondayLocal - WEEK_TZ_OFFSET_MS);
}

interface Tally {
  rounds: number;
  made: number;
  streak: number;
  best: number;
  duelsWon: number;
  duelsLost: number;
  chickens: number;
}

/** Bid, streak, duel and 🐔 numbers per player from real games (optionally only some players / since a date). */
async function tallies(opts: { ids?: string[]; since?: Date }) {
  const filter: Record<string, unknown> = {};
  if (opts.ids) filter["players.clerkUserId"] = { $in: opts.ids };
  if (opts.since) filter.completedAt = { $gte: opts.since };
  const games = await GameHistory.find(filter).select("players.clerkUserId rounds roastStats completedAt").sort({ completedAt: 1 }).lean();
  const only = opts.ids ? new Set(opts.ids) : null;
  const out = new Map<string, Tally>();
  const get = (id: string) => {
    let t = out.get(id);
    if (!t) out.set(id, (t = { rounds: 0, made: 0, streak: 0, best: 0, duelsWon: 0, duelsLost: 0, chickens: 0 }));
    return t;
  };
  for (const g of games) {
    if (g.players.some((p) => isBotId(p.clerkUserId))) continue; // practice
    const rounds = [...(g.rounds ?? [])].sort((a, b) => a.roundNumber - b.roundNumber);
    for (const r of rounds) {
      for (const x of r.playerResults) {
        if (only && !only.has(x.clerkUserId)) continue;
        const t = get(x.clerkUserId);
        t.rounds++;
        if (x.collected >= x.bid) {
          t.made++;
          t.streak++;
          t.best = Math.max(t.best, t.streak);
        } else {
          t.streak = 0;
        }
        for (const d of (x.duels ?? []) as { role?: string; won?: boolean; delta?: number }[]) {
          if (d.role === "target" && d.delta === 0) continue; // being challenged is not a duel of your own
          if (d.won) t.duelsWon++;
          else t.duelsLost++;
        }
      }
    }
    for (const [id, kinds] of Object.entries((g.roastStats ?? {}) as Record<string, Record<string, number>>)) {
      if (only && !only.has(id)) continue;
      if (kinds.chicken) get(id).chickens += kinds.chicken;
    }
  }
  return out;
}

export interface BoardRow {
  clerk_user_id: string;
  username: string;
  avatar_url: string;
  place: number;
  /** The number the board is sorted by. */
  value: number;
  /** A second number to show beside it (e.g. rounds played, duels lost). */
  detail?: number;
  tier?: string;
  provisional?: boolean;
  me: boolean;
}

export interface Board {
  scope: Scope;
  category: Category;
  since: string | null;
  rows: BoardRow[];
  /** Your own row when you aren't in the list shown (or why not). */
  me: BoardRow | null;
  /** You chose to stay off public boards (week, all). */
  hidden: boolean;
  min_rounds?: number;
}

type Entry = { id: string; value: number; detail?: number; tier?: string; provisional?: boolean };

/** Sort, give places (ties share a place), and attach names. */
async function finish(entries: Entry[], me: string, desc = true): Promise<{ rows: BoardRow[]; mine: BoardRow | null }> {
  entries.sort((a, b) => (desc ? b.value - a.value : a.value - b.value) || (b.detail ?? 0) - (a.detail ?? 0));
  const placed = entries.map((e, i) => ({ ...e, place: 0, i }));
  for (let i = 0; i < placed.length; i++) {
    placed[i].place = i > 0 && placed[i].value === placed[i - 1].value && (placed[i].detail ?? 0) === (placed[i - 1].detail ?? 0) ? placed[i - 1].place : i + 1;
  }
  const top = placed.slice(0, TOP);
  const mineEntry = placed.find((e) => e.id === me);
  const want = [...new Set([...top.map((e) => e.id), ...(mineEntry ? [me] : [])])];
  const profiles = new Map(
    (await Profile.find({ clerkUserId: { $in: want } }).select("clerkUserId username avatarUrl").lean()).map((p) => [p.clerkUserId, p]),
  );
  const toRow = (e: (typeof placed)[number]): BoardRow | null => {
    const p = profiles.get(e.id);
    if (!p) return null; // deleted account
    return {
      clerk_user_id: e.id,
      username: p.username,
      avatar_url: (p.avatarUrl as string) ?? "",
      place: e.place,
      value: e.value,
      ...(e.detail !== undefined ? { detail: e.detail } : {}),
      ...(e.tier ? { tier: e.tier, provisional: !!e.provisional } : {}),
      me: e.id === me,
    };
  };
  const rows = top.map(toRow).filter((r): r is BoardRow => !!r);
  const mine = mineEntry && !rows.some((r) => r.me) ? toRow(mineEntry) : null;
  return { rows, mine };
}

const cache = new Map<string, { at: number; entries: Entry[] }>();

/** The (cached) entries for a public board: everyone not hidden. */
async function publicEntries(scope: "week" | "all", category: Category, compute: () => Promise<Entry[]>) {
  const key = `${scope}:${category}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.entries;
  const entries = await compute();
  cache.set(key, { at: Date.now(), entries });
  return entries;
}

/** Drop cached public boards (e.g. when someone hides themselves). */
export const clearBoardCache = () => cache.clear();

async function hiddenIds(): Promise<Set<string>> {
  return new Set((await Profile.find({ hideFromRankings: true }).select("clerkUserId").lean()).map((p) => p.clerkUserId));
}

function fromTallies(t: Map<string, Tally>, category: Category, minRounds: number): Entry[] {
  const out: Entry[] = [];
  for (const [id, x] of t) {
    if (category === "bids" && x.rounds >= minRounds) out.push({ id, value: Math.round((x.made / x.rounds) * 1000) / 10, detail: x.rounds });
    if (category === "streak" && x.best > 0) out.push({ id, value: x.best });
    if (category === "duels" && x.duelsWon > 0) out.push({ id, value: x.duelsWon, detail: x.duelsLost });
    if (category === "chicken" && x.chickens > 0) out.push({ id, value: x.chickens });
  }
  return out;
}

export async function board(me: string, scope: Scope, category: Category): Promise<Board> {
  if (category === "chicken" && scope !== "friends") {
    throw new BoardError("The hall of shame is only shown among friends");
  }
  const since = scope === "week" ? weekStart() : null;
  const hidden = !!(await Profile.findOne({ clerkUserId: me }).select("hideFromRankings").lean())?.hideFromRankings;
  const minRounds = MIN_ROUNDS[scope];
  let entries: Entry[];

  if (scope === "friends") {
    const ids = [me, ...(await friendIds(me))];
    if (category === "crown") {
      const ratings = new Map((await Rating.find({ clerkUserId: { $in: ids } }).lean()).map((r) => [r.clerkUserId, r]));
      entries = ids
        .filter((id) => ratings.has(id))
        .map((id) => {
          const r = ratings.get(id)!;
          return { id, value: r.rating, detail: r.games, tier: tierOf(r.rating), provisional: r.games < PROVISIONAL_GAMES };
        });
    } else {
      entries = fromTallies(await tallies({ ids }), category, minRounds);
    }
  } else {
    const all = await publicEntries(scope, category, async () => {
      const hide = await hiddenIds();
      let list: Entry[];
      if (category === "crown" && scope === "all") {
        list = (await Rating.find({ games: { $gte: PROVISIONAL_GAMES } }).sort({ rating: -1 }).limit(500).lean()).map((r) => ({
          id: r.clerkUserId,
          value: r.rating,
          detail: r.games,
          tier: tierOf(r.rating),
          provisional: false,
        }));
      } else if (category === "crown") {
        // This week: rating gained since Monday.
        const sums = await RatingEvent.aggregate<{ _id: string; gain: number; games: number }>([
          { $match: { at: { $gte: since } } },
          { $group: { _id: "$clerkUserId", gain: { $sum: "$delta" }, games: { $sum: 1 } } },
        ]);
        list = sums.map((s) => ({ id: s._id, value: s.gain, detail: s.games }));
      } else {
        list = fromTallies(await tallies({ since: since ?? undefined }), category, minRounds);
      }
      return list.filter((e) => !hide.has(e.id));
    });
    entries = all;
  }

  const { rows, mine } = await finish(entries, me);
  return {
    scope,
    category,
    since: since ? since.toISOString() : null,
    rows,
    me: mine,
    hidden,
    ...(category === "bids" ? { min_rounds: minRounds } : {}),
  };
}

export class BoardError extends Error {}
