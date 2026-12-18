// Profile stats, worked out from finished games.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { GameHistory } from "../src/models/GameHistory.js";
import { playerStats } from "../src/services/statsService.js";

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
});

type R = [bid: number, collected: number, duels?: { role: string; won: boolean; delta: number }[]];
let n = 0;
/** One finished game. `ranks`/`scores` by user; `rounds` lists my [bid, collected] per round. */
function game(at: string, players: [id: string, score: number, rank: number][], rounds: R[], roastStats: object = {}) {
  return GameHistory.create({
    roomId: new mongoose.Types.ObjectId(),
    roomName: `T${n++}`,
    creatorId: players[0][0],
    cardsPerPlayer: 10,
    totalRounds: rounds.length,
    players: players.map(([id, finalScore, rank]) => ({ clerkUserId: id, username: id.toUpperCase(), finalScore, rank })),
    rounds: rounds.map(([bid, collected, duels], i) => ({
      roundNumber: i + 1,
      playerResults: [{ clerkUserId: "me", username: "ME", bid, collected, pointsEarned: collected >= bid ? bid : 0, duels }],
    })),
    roastStats,
    completedAt: new Date(at),
  });
}

describe("profile stats", () => {
  it("counts wins, bids, streaks, duels, roasts and a rival", async () => {
    // Oldest first: made, made | missed, made, made, made
    await game("2026-12-01", [["me", 300, 1], ["rafi", 200, 2], ["nadia", 50, 3]], [[100, 120], [0, 0, [{ role: "target", won: true, delta: 100 }]]],
      { me: { slap: 2, chicken: 1 }, rafi: { egg: 3 } });
    await game("2026-12-05", [["rafi", 400, 1], ["me", 100, 2]], [[200, 150, [{ role: "challenger", won: false, delta: -80 }]], [60, 60], [40, 90], [30, 30]],
      { me: { slap: 1, punch: 2 } });
    // Practice (bots) and someone else's game don't count
    await game("2026-12-06", [["me", 999, 1], ["bot:x:1", 0, 2]], [[500, 999]]);
    await GameHistory.create({ roomId: new mongoose.Types.ObjectId(), roomName: "other", creatorId: "x", cardsPerPlayer: 5, totalRounds: 1, players: [{ clerkUserId: "x", username: "X", finalScore: 1, rank: 1 }], rounds: [] });

    const s = await playerStats("me");
    expect(s).toMatchObject({
      games: 2,
      practiceGames: 1,
      wins: 1,
      winPercent: 50,
      podiums: 2,
      lastPlaces: 1, // 2nd of 2
      bestScore: 300,
      averageScore: 200,
      averageFinish: 1.5,
      rounds: 6,
      bidsMade: 5,
      bidPercent: 83.3,
      bestBidStreak: 3,
      currentBidStreak: 3,
      zeroBidsMade: 1,
      biggestBidMade: 100,
      duelsWon: 1,
      duelsLost: 1,
      duelPoints: 20,
      chickens: 1,
      roastTaken: { slap: 3, punch: 2 },
      rival: { id: "rafi", name: "RAFI", games: 2, yourWins: 1, theirWins: 1 },
    });
  });

  it("is empty for a new player", async () => {
    expect(await playerStats("nobody")).toMatchObject({ games: 0, winPercent: null, bidPercent: null, rival: null, bestScore: null });
  });
});
