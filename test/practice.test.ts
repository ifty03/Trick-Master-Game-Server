// Practice against bots: the bots play on their own, can be challenged (and
// answer at once), sometimes challenge you, and stay out of "recent players".

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Room } from "../src/models/Room.js";
import { RoomPlayer } from "../src/models/RoomPlayer.js";
import { GameState } from "../src/models/GameState.js";
import { GameHistory } from "../src/models/GameHistory.js";
import { Profile } from "../src/models/Profile.js";
import * as svc from "../src/services/gameService.js";
import { createPractice, recentPlayers, rematch } from "../src/services/roomService.js";
import { sweepOnce } from "../src/lib/sweeper.js";
import { isBotId, botLevelOf } from "../src/lib/bots.js";
import { mapRoom } from "../src/lib/serialize.js";
import { botBrain } from "../src/lib/botBrain.js";
import { Rating } from "../src/models/Rating.js";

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
  await Profile.create({ clerkUserId: "me", username: "Me" });
});

afterEach(() => vi.restoreAllMocks());

const practice = (o: Partial<Parameters<typeof createPractice>[0]> = {}) =>
  createPractice({ userId: "me", username: "Me", bots: 3, cardsPerPlayer: 10, totalRounds: 1, roastMode: true, challengeMode: false, ...o });

const seatUser = async (roomId: string, seat: number) => (await RoomPlayer.findOne({ roomId, seatOrder: seat }))!.clerkUserId;

/** Play until the game ends: I act on my turns, bots act when their deadline passes. */
async function playOut(roomId: string, onChallenge?: () => Promise<void>) {
  for (let step = 0; step < 400; step++) {
    const gs = await GameState.findOne({ roomId });
    if (!gs) return; // archived
    if (gs.phase === "challenge") {
      if (onChallenge) await onChallenge();
      await svc.challengeDone(roomId, "me").catch(() => {});
      continue;
    }
    if (gs.phase === "scoring") {
      await svc.markReady(roomId, "me");
      continue;
    }
    const seat = gs.phase === "dealing" ? gs.dealerSeat : gs.currentTurnSeat;
    const uid = await seatUser(roomId, seat);
    if (uid === "me") {
      if (gs.phase === "dealing") await svc.shuffleAndDeal(roomId, "me");
      else if (gs.phase === "bidding") await svc.submitBid(roomId, "me", 10);
      else await svc.playCard(roomId, "me", (gs.hands as Record<string, number[]>).me[0]);
    } else {
      await GameState.updateOne({ roomId }, { $set: { turnDeadline: new Date(Date.now() - 1) } });
      await sweepOnce();
    }
  }
  throw new Error("game did not finish");
}

describe("practice vs bots", () => {
  it("starts at once with the bots seated, stays out of the lobby, and plays to the end", async () => {
    const { room } = await practice();
    const roomId = String(room._id);
    expect(room.status).toBe("playing");
    expect(room.practice).toBe(true);
    const seats = await RoomPlayer.find({ roomId }).lean();
    expect(seats).toHaveLength(4);
    expect(seats.filter((s) => isBotId(s.clerkUserId)).every((s) => s.status === "autopilot")).toBe(true);

    await playOut(roomId);
    const h = (await GameHistory.findOne({ roomId }).lean())!;
    expect(h.players).toHaveLength(4);
    expect(await recentPlayers("me")).toEqual([]); // bots aren't "people you played with"
    expect(await Rating.countDocuments({})).toBe(0); // practice is never rated
  }, 60_000);

  it("caps the bots at five and needs at least one", async () => {
    const { room } = await practice({ bots: 99 });
    expect(await RoomPlayer.countDocuments({ roomId: room._id })).toBe(6);
    const { room: r2 } = await practice({ bots: 0 });
    expect(await RoomPlayer.countDocuments({ roomId: r2._id })).toBe(2);
  });

  it("lets you challenge a bot, which answers straight away", async () => {
    vi.spyOn(botBrain, "thinkChallenge").mockReturnValue(-1); // bots never challenge
    vi.spyOn(botBrain, "thinkAnswer").mockReturnValue(false); // a bot declines
    const { room } = await practice({ challengeMode: true, bots: 2 });
    const roomId = String(room._id);
    let challenged = false;
    let chicken: string | undefined;
    await playOut(roomId, async () => {
      if (challenged) return;
      challenged = true;
      const gs = (await GameState.findOne({ roomId }))!;
      const bot = Object.entries(gs.bids as Record<string, number>).find(([u, b]) => isBotId(u) && b > 0)?.[0];
      if (!bot) return;
      chicken = bot;
      await svc.throwChallenge(roomId, "me", bot);
      const after = (await GameState.findOne({ roomId }))!;
      expect((after.challenges as any[])[0]).toMatchObject({ challengerId: "me", targetId: bot, status: "declined" });
      expect((after as any).nicknames[bot]).toEqual({ id: "chicken", by: "me" });
    });
    expect(challenged).toBe(true);
    // The decline is counted for the profile stats.
    if (chicken) expect(((await GameHistory.findOne({ roomId }).lean())!.roastStats as any)[chicken]).toEqual({ chicken: 1 });
  }, 60_000);

  it("sometimes has a bot challenge you", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.1); // under the chance...
    vi.spyOn(botBrain, "thinkChallenge").mockReturnValue(100); // ...and it likes the odds
    const { room } = await practice({ challengeMode: true, bots: 2 });
    const roomId = String(room._id);
    let seen: any[] = [];
    await playOut(roomId, async () => {
      const gs = (await GameState.findOne({ roomId }))!;
      seen = gs.challenges as any[];
      if (seen.some((c) => c.targetId === "me" && c.status === "pending")) await svc.answerChallenge(roomId, "me", true);
    });
    expect(seen.length).toBe(1);
    expect(isBotId(seen[0].challengerId)).toBe(true);
    expect(seen[0].targetId).toBe("me");
  }, 60_000);

  it("uses the chosen bot level, normal if none was chosen", async () => {
    const seen: string[] = [];
    const real = botBrain.thinkBid;
    vi.spyOn(botBrain, "thinkBid").mockImplementation((v, ...rest) => (seen.push(v.level), real(v, ...rest)));
    const { room } = await practice({ bots: 1, botLevel: "easy" });
    expect(mapRoom(room).bot_level).toBe("easy");
    await playOut(String(room._id));
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["easy"]));
    expect((await practice({ bots: 1 })).room.botLevel).toBe("normal");
    expect(botLevelOf("impossible")).toBe("normal");
  }, 60_000);

  it("rematch of a practice game deals a new practice game", async () => {
    const { room } = await practice({ bots: 2, botLevel: "hard" });
    const roomId = String(room._id);
    await playOut(roomId);
    const { room: next, created } = await rematch(roomId, "me", "Me");
    expect(created).toBe(true);
    expect(next.practice).toBe(true);
    expect(next.botLevel).toBe("hard");
    expect(next.status).toBe("playing");
    expect(await RoomPlayer.countDocuments({ roomId: next._id })).toBe(3);
    expect(await Room.countDocuments({ status: "waiting" })).toBe(0);
  }, 60_000);
});
