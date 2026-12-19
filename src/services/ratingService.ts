// Crown Rating: rating finished games, reading ratings back (yours, your friends',
// one game's changes) and rating past games once (back-fill).
//
// Rated: games that were played to the end, not practice, with at least two human
// players. Bots are ignored. A player who walked out of a finished game counts as
// finishing last.
import { Rating } from "../models/Rating.js";
import { RatingEvent } from "../models/RatingEvent.js";
import { GameHistory } from "../models/GameHistory.js";
import { GameStat } from "../models/GameStat.js";
import { Profile } from "../models/Profile.js";
import { isBotId } from "../lib/bots.js";
import { PROVISIONAL_GAMES, ratingChanges, START_RATING, tierOf, type EloPlayer } from "../lib/elo.js";
import { friendIds } from "./friendService.js";

const DAY_MS = 24 * 60 * 60_000;

export interface Placing {
  id: string;
  rank: number;
  /** Walked out before the end: counts as last. */
  left?: boolean;
}

/** Rate one finished game. Does nothing if it was already rated or has fewer than two humans. */
export async function rateGame(gameId: string, placings: Placing[], at = new Date()) {
  const humans = placings.filter((p) => !isBotId(p.id));
  if (humans.length < 2) return null;
  if (await RatingEvent.exists({ gameId })) return null;

  // Leavers share last place.
  const worst = Math.max(...humans.filter((h) => !h.left).map((h) => h.rank), 0) + 1;
  const ids = humans.map((h) => h.id);
  const rows = await Rating.find({ clerkUserId: { $in: ids } }).lean();
  const byId = new Map(rows.map((r) => [r.clerkUserId, r]));
  const players: EloPlayer[] = humans.map((h) => ({
    id: h.id,
    rating: byId.get(h.id)?.rating ?? START_RATING,
    games: byId.get(h.id)?.games ?? 0,
    rank: h.left ? worst : h.rank,
  }));

  // How often each pair already played rated games in the day before this one.
  const recent = await RatingEvent.find({ clerkUserId: { $in: ids }, at: { $gte: new Date(at.getTime() - DAY_MS), $lt: at } })
    .select("clerkUserId opponents")
    .lean();
  const together = (a: string, b: string) => recent.filter((e) => e.clerkUserId === a && e.opponents.includes(b)).length;

  const changes = ratingChanges(players, together);
  try {
    await RatingEvent.insertMany(
      players.map((p) => ({
        gameId,
        clerkUserId: p.id,
        before: p.rating,
        after: p.rating + (changes.get(p.id) ?? 0),
        delta: changes.get(p.id) ?? 0,
        rank: p.rank,
        opponents: ids.filter((id) => id !== p.id),
        at,
      })),
      { ordered: true },
    );
  } catch (e) {
    // Rated at the same moment by another call: that one wins.
    if ((e as { code?: number }).code === 11000) return null;
    throw e;
  }
  await Rating.bulkWrite(
    players.map((p) => {
      const after = p.rating + (changes.get(p.id) ?? 0);
      return {
        updateOne: {
          filter: { clerkUserId: p.id },
          update: {
            $set: { rating: after, lastGameAt: at },
            $inc: { games: 1 },
            // A first game starts the peak at the starting rating, so losing it never shows a peak below 1000.
            $max: { peak: byId.has(p.id) ? after : Math.max(after, START_RATING) },
          },
          upsert: true,
        },
      };
    }),
  );
  return changes;
}

/** Rate a game that just finished, from its saved history. */
export async function rateFinishedGame(roomId: string, leftIds: string[]) {
  const h = await GameHistory.findOne({ roomId }).select("players completedAt").lean();
  if (!h) return null;
  const left = new Set(leftIds);
  return rateGame(
    String(roomId),
    h.players.map((p) => ({ id: p.clerkUserId, rank: p.rank, left: left.has(p.clerkUserId) })),
    h.completedAt ? new Date(h.completedAt) : new Date(),
  );
}

/**
 * Rate every past game that wasn't rated yet, oldest first, so ratings come out
 * as if the system had always been there. Games known to have ended early are skipped.
 */
export async function backfill(): Promise<number> {
  let rated = 0;
  const cursor = GameHistory.find({}).select("roomId players rounds totalRounds completedAt").sort({ completedAt: 1 }).lean().cursor();
  for await (const h of cursor) {
    const gameId = String(h.roomId);
    if (await RatingEvent.exists({ gameId })) continue;
    const stat = await GameStat.findOne({ roomId: gameId }).select("endReason practice").lean();
    if (stat) {
      if (stat.practice || stat.endReason !== "completed") continue;
    } else if ((h.rounds?.length ?? 0) < h.totalRounds) {
      continue; // older game with no record of how it ended: only count it if all rounds were played
    }
    const r = await rateGame(
      gameId,
      h.players.map((p) => ({ id: p.clerkUserId, rank: p.rank })),
      h.completedAt ? new Date(h.completedAt) : new Date(),
    );
    if (r) rated++;
  }
  return rated;
}

function card(r: { rating: number; games: number; peak?: number } | null | undefined) {
  const rating = r?.rating ?? START_RATING;
  const games = r?.games ?? 0;
  return {
    rating,
    games,
    peak: r?.peak ?? rating,
    tier: tierOf(rating),
    provisional: games < PROVISIONAL_GAMES,
    games_to_settle: Math.max(0, PROVISIONAL_GAMES - games),
  };
}

/** Your rating, place among settled players, and recent changes. */
export async function mine(userId: string) {
  const r = await Rating.findOne({ clerkUserId: userId }).lean();
  const hidden = !!(await Profile.findOne({ clerkUserId: userId }).select("hideFromRankings").lean())?.hideFromRankings;
  const c = card(r);
  const place = c.provisional ? null : (await Rating.countDocuments({ games: { $gte: PROVISIONAL_GAMES }, rating: { $gt: c.rating } })) + 1;
  const players = await Rating.countDocuments({ games: { $gte: PROVISIONAL_GAMES } });
  const recent = await RatingEvent.find({ clerkUserId: userId }).sort({ at: -1 }).limit(10).select("gameId delta after rank at").lean();
  return {
    ...c,
    hidden,
    place,
    players,
    recent: recent.map((e) => ({ game_id: e.gameId, delta: e.delta, rating: e.after, rank: e.rank, at: new Date(e.at).toISOString() })),
  };
}

/** You and your friends, best first. */
export async function friendsBoard(userId: string) {
  const ids = [userId, ...(await friendIds(userId))];
  const [ratings, profiles] = await Promise.all([
    Rating.find({ clerkUserId: { $in: ids } }).lean(),
    Profile.find({ clerkUserId: { $in: ids } }).select("clerkUserId username avatarUrl").lean(),
  ]);
  const byId = new Map(ratings.map((r) => [r.clerkUserId, r]));
  return profiles
    .map((p) => ({
      clerk_user_id: p.clerkUserId,
      username: p.username,
      avatar_url: (p.avatarUrl as string) ?? "",
      me: p.clerkUserId === userId,
      ...card(byId.get(p.clerkUserId)),
    }))
    .sort((a, b) => Number(a.provisional) - Number(b.provisional) || b.rating - a.rating || a.username.localeCompare(b.username));
}

/** How one game changed the ratings of the people in it (only for those players). */
export async function gameChanges(gameId: string, userId: string) {
  const events = await RatingEvent.find({ gameId }).select("clerkUserId before after delta").lean();
  if (!events.some((e) => e.clerkUserId === userId)) return {};
  const settled = new Map((await Rating.find({ clerkUserId: { $in: events.map((e) => e.clerkUserId) } }).select("clerkUserId games").lean()).map((r) => [r.clerkUserId, r.games]));
  return Object.fromEntries(
    events.map((e) => [
      e.clerkUserId,
      { before: e.before, after: e.after, delta: e.delta, tier: tierOf(e.after), provisional: (settled.get(e.clerkUserId) ?? 0) < PROVISIONAL_GAMES },
    ]),
  );
}

/** Account deleted: forget their rating. */
export async function forgetUser(userId: string) {
  await Promise.all([Rating.deleteOne({ clerkUserId: userId }), RatingEvent.deleteMany({ clerkUserId: userId })]);
}
