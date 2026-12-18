// Game analytics: one GameStat per game with how it ended, how long it took
// and how often the autopilot played for an absent human; the summary maths;
// and the owner-only endpoint's key check.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { RoomPlayer } from "../src/models/RoomPlayer.js";
import { GameState } from "../src/models/GameState.js";
import { GameStat } from "../src/models/GameStat.js";
import { Profile } from "../src/models/Profile.js";
import * as svc from "../src/services/gameService.js";
import { createPractice } from "../src/services/roomService.js";
import { summary } from "../src/services/analytics.js";
import { sweepOnce } from "../src/lib/sweeper.js";
import { config } from "../src/config.js";
import app from "../src/app.js";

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

const seatUser = async (roomId: string, seat: number) => (await RoomPlayer.findOne({ roomId, seatOrder: seat }))!.clerkUserId;

/** Play a practice game to the end. With `away`, I never act: the autopilot plays my seat too. */
async function playOut(roomId: string, away = false) {
  for (let step = 0; step < 400; step++) {
    const gs = await GameState.findOne({ roomId });
    if (!gs) return;
    if (gs.phase === "challenge") {
      await svc.challengeDone(roomId, "me").catch(() => {});
      continue;
    }
    if (gs.phase === "scoring") {
      await svc.markReady(roomId, "me");
      continue;
    }
    const seat = gs.phase === "dealing" ? gs.dealerSeat : gs.currentTurnSeat;
    const uid = await seatUser(roomId, seat);
    if (uid === "me" && !away) {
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

const practice = () =>
  createPractice({ userId: "me", username: "Me", bots: 3, cardsPerPlayer: 6, totalRounds: 1, roastMode: false, challengeMode: false });

describe("game analytics", () => {
  it("records a finished game: who played, how it ended, and my moves", async () => {
    const { room } = await practice();
    const roomId = String(room._id);
    expect(await GameStat.findOne({ roomId }).lean()).toMatchObject({ humans: 1, bots: 3, practice: true, finishedAt: null });

    await playOut(roomId);
    const g = (await GameStat.findOne({ roomId }).lean())!;
    expect(g.endReason).toBe("completed");
    expect(g.finishedAt).toBeInstanceOf(Date);
    expect(g.roundsPlayed).toBe(1);
    expect(g.moves).toBe(1 + 6); // my bid and my six cards; bots aren't counted
    expect(g.autoMoves).toBe(0);
  }, 60_000);

  it("counts moves the autopilot made for an absent human", async () => {
    const { room } = await practice();
    const roomId = String(room._id);
    await playOut(roomId, true);
    const g = (await GameStat.findOne({ roomId }).lean())!;
    expect(g.moves).toBe(7);
    expect(g.autoMoves).toBe(7);
  }, 60_000);

  it("records why a game ended early", async () => {
    const { room } = await practice();
    const roomId = String(room._id);
    await svc.hostEndGame(roomId, "me");
    expect((await GameStat.findOne({ roomId }).lean())!.endReason).toBe("ended_by_host");
  }, 60_000);

  it("summarises the last days", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const ago = (min: number) => new Date(now.getTime() - min * 60_000);
    const base = { cardsPerPlayer: 10, roundsPlanned: 5, humans: 4 };
    await GameStat.create([
      { ...base, roomId: "a", startedAt: ago(100), finishedAt: ago(80), endReason: "completed", moves: 100, autoMoves: 10 },
      { ...base, roomId: "b", startedAt: ago(100), finishedAt: ago(60), endReason: "completed", moves: 100, autoMoves: 0 },
      { ...base, roomId: "c", startedAt: ago(100), finishedAt: ago(95), endReason: "abandoned", moves: 20, autoMoves: 10, humans: 2 },
      { ...base, roomId: "d", startedAt: ago(10), practice: true, humans: 1, bots: 3, challengeMode: true },
      { ...base, roomId: "old", startedAt: ago(60 * 24 * 30), finishedAt: ago(60 * 24 * 30 - 5), endReason: "completed" },
    ]);
    const s = await summary(7, now);
    expect(s).toMatchObject({
      started: 4,
      stillRunning: 1,
      practice: 1,
      endedBy: { completed: 2, abandoned: 1 },
      completedPercent: 66.7,
      endedEarlyPercent: 33.3,
      averageMinutes: 30, // 20 and 40 minutes
      medianMinutes: 30,
      averageHumans: 2.8, // (4 + 4 + 2 + 1) / 4
      autopilotPercent: 9.1, // 20 of 220
      challengeTables: 1,
    });
  });
});

describe("admin stats endpoint", () => {
  let server: http.Server;
  let url: string;
  beforeAll(async () => {
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/stats`;
  });
  afterAll(async () => {
    config.adminKey = "";
    await new Promise((r) => server.close(r));
  });

  it("is off without ADMIN_KEY and needs the right key", async () => {
    config.adminKey = "";
    expect((await fetch(url, { headers: { "x-admin-key": "anything" } })).status).toBe(404);
    config.adminKey = "s3cret-key";
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { "x-admin-key": "wrong" } })).status).toBe(401);
    const ok = await fetch(`${url}?days=30`, { headers: { "x-admin-key": "s3cret-key" } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ days: 30, started: 0 });
  });
});
