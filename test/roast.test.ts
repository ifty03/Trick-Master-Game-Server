// Roast moments: the rules, the server's checks on every hit/nickname, the
// longer results screen, and the end-of-game ceremony after archiving.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { io as connect, type Socket } from "socket.io-client";
import { initSocket } from "../src/socket/index.js";
import { Room } from "../src/models/Room.js";
import { RoomPlayer } from "../src/models/RoomPlayer.js";
import { GameState } from "../src/models/GameState.js";
import { GameHistory } from "../src/models/GameHistory.js";
import * as svc from "../src/services/gameService.js";
import { invalidateRoast } from "../src/services/roastService.js";
import { lastPlace, missedBid, RateLimiter, ROAST_SCORING_MS } from "../src/lib/roast.js";
import { SCORING_MS } from "../src/lib/deadlines.js";
import { sweepOnce } from "../src/lib/sweeper.js";

describe("roast rules", () => {
  it("finds who missed their bid", () => {
    expect(missedBid({ a: 50, b: 0, c: 30, d: null }, { a: 45, b: 0, c: 30, d: 99 })).toEqual(["a"]);
  });

  it("finds last place, including ties, but not when everyone is level", () => {
    expect(lastPlace({ a: 100, b: 20, c: 20 })).toEqual(["b", "c"]);
    expect(lastPlace({ a: 50, b: 50 })).toEqual([]);
    expect(lastPlace({ a: 50 })).toEqual([]);
  });

  it("rate-limits hits to a steady rate with short bursts", () => {
    const t0 = 1_000_000;
    const rl = new RateLimiter(8, 8, t0);
    let ok = 0;
    for (let i = 0; i < 20; i++) if (rl.take(t0)) ok++;
    expect(ok).toBe(8);
    expect(rl.take(t0 + 125)).toBe(true); // one more token after 1/8 s
    expect(rl.take(t0 + 125)).toBe(false);
  });
});

// ---------------------------------------------------------------------------

let mongo: MongoMemoryServer;
let server: http.Server;
let url: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  server = http.createServer();
  initSocket(server);
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  sockets.forEach((s) => s.disconnect());
  await new Promise((r) => setTimeout(r, 300)); // let disconnect handlers finish
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  sockets.splice(0).forEach((s) => s.disconnect());
  await new Promise((r) => setTimeout(r, 100));
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function join(roomId: string, userId: string): Promise<Socket> {
  return new Promise((resolve) => {
    const s = connect(url, { transports: ["websocket"], forceNew: true });
    sockets.push(s);
    s.on("connect", () => {
      s.emit("join:room", { roomId, userId });
      setTimeout(() => resolve(s), 80);
    });
  });
}

type Ack = { ok: boolean; reason?: string };
const send = (s: Socket, event: string, payload: unknown) =>
  new Promise<Ack>((resolve) => s.emit(event, payload, (res: Ack) => resolve(res)));

async function newGame(opts: { roast?: boolean; players?: number; rounds?: number } = {}) {
  const room = await Room.create({
    name: "Roast table",
    creatorId: "u1",
    status: "waiting",
    cardsPerPlayer: 2,
    totalRounds: opts.rounds ?? 2,
    roastMode: opts.roast ?? true,
  });
  const roomId = String(room._id);
  for (let i = 1; i <= (opts.players ?? 3); i++) {
    await RoomPlayer.create({ roomId, clerkUserId: `u${i}`, username: `P${i}`, seatOrder: i });
  }
  await svc.startGame(roomId, "u1");
  return roomId;
}

/** Jump straight to the results screen: u1 bid 50 and took 10 (missed). */
async function toScoring(roomId: string) {
  await GameState.updateOne(
    { roomId },
    {
      $set: {
        phase: "scoring",
        bids: { u1: 50, u2: 0, u3: 0 },
        tricksCollected: { u1: 10, u2: 15, u3: 5 },
        turnDeadline: new Date(Date.now() + 60_000),
      },
    }
  );
  invalidateRoast(roomId);
}

const stats = async (roomId: string) => ((await GameState.findOne({ roomId }).lean())?.roastStats ?? {}) as any;

describe("roast on the round results screen", () => {
  it("lets players hit whoever missed, and tells the rest of the table", async () => {
    const roomId = await newGame();
    await toScoring(roomId);
    const [, s2, s3] = [await join(roomId, "u1"), await join(roomId, "u2"), await join(roomId, "u3")];

    const seen: any[] = [];
    s3.on("roast:hit", (e) => seen.push(e));
    const echoToSender: any[] = [];
    s2.on("roast:hit", (e) => echoToSender.push(e));

    expect(await send(s2, "roast:hit", { targetId: "u1", type: "slap" })).toEqual({ ok: true });
    expect(await send(s2, "roast:hit", { targetId: "u1", type: "chappal" })).toEqual({ ok: true });
    await wait(150);
    expect(seen).toEqual([
      { from_id: "u2", target_id: "u1", type: "slap" },
      { from_id: "u2", target_id: "u1", type: "chappal" },
    ]);
    expect(echoToSender).toEqual([]); // the sender plays it locally
    expect((await stats(roomId)).u1).toEqual({ slap: 1, chappal: 1 });
  });

  it("refuses hits that break the rules", async () => {
    const roomId = await newGame();
    await toScoring(roomId);
    const s1 = await join(roomId, "u1");
    const s2 = await join(roomId, "u2");

    expect((await send(s2, "roast:hit", { targetId: "u3", type: "slap" })).ok).toBe(false); // u3 made their bid
    expect((await send(s1, "roast:hit", { targetId: "u1", type: "slap" })).ok).toBe(false); // yourself
    expect((await send(s2, "roast:hit", { targetId: "u1", type: "brick" })).ok).toBe(false); // not a preset
    expect((await send(s2, "roast:hit", { targetId: "stranger", type: "slap" })).ok).toBe(false);

    const outsider = await join(roomId, "u9");
    expect((await send(outsider, "roast:hit", { targetId: "u1", type: "slap" })).ok).toBe(false);

    await Room.updateOne({ _id: roomId }, { $set: { roastMode: false } });
    invalidateRoast(roomId);
    expect(await send(s2, "roast:hit", { targetId: "u1", type: "slap" })).toEqual({ ok: false, reason: "Roast mode is off" });
    expect(await stats(roomId)).toEqual({});
  });

  it("refuses hits outside the results screen", async () => {
    const roomId = await newGame();
    const s2 = await join(roomId, "u2");
    expect((await send(s2, "roast:hit", { targetId: "u1", type: "slap" })).ok).toBe(false); // still dealing
  });

  it("limits how fast one phone can hit", async () => {
    const roomId = await newGame();
    await toScoring(roomId);
    const s2 = await join(roomId, "u2");
    const results = await Promise.all(Array.from({ length: 20 }, () => send(s2, "roast:hit", { targetId: "u1", type: "punch" })));
    const ok = results.filter((r) => r.ok).length;
    expect(ok).toBeGreaterThanOrEqual(8);
    expect(ok).toBeLessThanOrEqual(10);
    expect(results.some((r) => r.reason === "Too fast")).toBe(true);
  });

  it("gives preset nicknames only, and shows them to everyone", async () => {
    const roomId = await newGame();
    await toScoring(roomId);
    const s2 = await join(roomId, "u2");
    const s3 = await join(roomId, "u3");
    const seen: any[] = [];
    s3.on("roast:nickname", (e) => seen.push(e));

    expect((await send(s2, "roast:nickname", { targetId: "u1", nickname: "you are bad" })).ok).toBe(false);
    expect(await send(s2, "roast:nickname", { targetId: "u1", nickname: "daak_raja" })).toEqual({ ok: true });
    await wait(150);
    expect(seen).toEqual([{ from_id: "u2", target_id: "u1", nickname: "daak_raja" }]);
    const gs = await GameState.findOne({ roomId }).lean();
    expect((gs as any).nicknames).toEqual({ u1: { id: "daak_raja", by: "u2" } });
  });

  it("lets only the roasted player swear revenge", async () => {
    const roomId = await newGame();
    await toScoring(roomId);
    const s1 = await join(roomId, "u1");
    const s2 = await join(roomId, "u2");
    expect((await send(s1, "roast:revenge", {})).ok).toBe(true);
    expect((await send(s2, "roast:revenge", {})).ok).toBe(false);
  });
});

// Play a real round: the first bidder bids far more than they can take.
async function playRoundWithAMiss(roomId: string) {
  let gs = (await GameState.findOne({ roomId }))!;
  const seatUser = async (seat: number) => (await RoomPlayer.findOne({ roomId, seatOrder: seat }))!.clerkUserId;
  if (gs.phase === "dealing") await svc.shuffleAndDeal(roomId, await seatUser(gs.dealerSeat));
  gs = (await GameState.findOne({ roomId }))!;
  let first = true;
  while (gs.phase === "bidding") {
    await svc.submitBid(roomId, await seatUser(gs.currentTurnSeat), first ? 9999 : 0);
    first = false;
    gs = (await GameState.findOne({ roomId }))!;
  }
  while (gs && gs.phase === "playing") {
    const u = await seatUser(gs.currentTurnSeat);
    await svc.playCard(roomId, u, (gs.hands as Record<string, number[]>)[u][0]);
    gs = (await GameState.findOne({ roomId }))!;
  }
  return gs;
}

describe("roast timing and nicknames across rounds", () => {
  it("keeps the results screen up longer when there is someone to roast", async () => {
    const roomId = await newGame({ roast: true });
    const gs = await playRoundWithAMiss(roomId);
    expect(gs.phase).toBe("scoring");
    const left = gs.turnDeadline!.getTime() - Date.now();
    expect(left).toBeGreaterThan(ROAST_SCORING_MS - 3000);

    const plain = await newGame({ roast: false });
    const gs2 = await playRoundWithAMiss(plain);
    expect(gs2.turnDeadline!.getTime() - Date.now()).toBeLessThanOrEqual(SCORING_MS + 100);
  });

  it("keeps a nickname through the next round, then clears it", async () => {
    const roomId = await newGame({ rounds: 3 });
    await playRoundWithAMiss(roomId);
    await GameState.updateOne({ roomId }, { $set: { "nicknames.u1": { id: "murgi_master", by: "u2" } } });

    // Next round starts: the nickname is still on the badge.
    await GameState.updateOne({ roomId }, { $set: { turnDeadline: new Date(Date.now() - 1) } });
    await sweepOnce();
    let gs = (await GameState.findOne({ roomId }))!;
    expect(gs.phase).toBe("dealing");
    expect((gs as any).nicknames).toEqual({ u1: { id: "murgi_master", by: "u2" } });

    // That round's results: a fresh roast begins.
    gs = await playRoundWithAMiss(roomId);
    expect(gs.phase).toBe("scoring");
    expect((gs as any).nicknames).toEqual({});
  });
});

describe("last-place ceremony after the game", () => {
  it("archives roast mode and counts, and still accepts hits on last place", async () => {
    const roomId = await newGame({ rounds: 1 });
    // Give u1 a head start and u3 the bottom so the last place is clear.
    await GameState.updateOne({ roomId }, { $set: { scores: { u1: 500, u2: 200, u3: -100 }, "roastStats.u3": { slap: 4 } } });
    await playRoundWithAMiss(roomId); // the only round: the game finishes and is archived
    expect(await GameState.findOne({ roomId })).toBeNull();
    const h = (await GameHistory.findOne({ roomId }).lean())!;
    expect(h.roastMode).toBe(true);
    expect((h.roastStats as any).u3).toEqual({ slap: 4 });

    const last = h.players.slice().sort((a, b) => a.finalScore - b.finalScore)[0].clerkUserId;
    const other = h.players.find((p) => p.clerkUserId !== last)!.clerkUserId;
    const s = await join(roomId, other);
    expect(await send(s, "roast:hit", { targetId: last, type: "tomato" })).toEqual({ ok: true });
    const notLast = h.players.find((p) => p.clerkUserId !== last && p.clerkUserId !== other)!.clerkUserId;
    expect((await send(s, "roast:hit", { targetId: notLast, type: "tomato" })).ok).toBe(false);
    await wait(150);
    const after = (await GameHistory.findOne({ roomId }).lean())!;
    expect((after.roastStats as any)[last].tomato).toBe(1);
  });
});

describe("quick emotes", () => {
  it("shows a preset emote to the rest of the table, refuses others, and rate-limits", async () => {
    const roomId = await newGame();
    const a = await join(roomId, "u1");
    const b = await join(roomId, "u2");
    const outsider = await join(roomId, "stranger");
    const got: unknown[] = [];
    b.on("emote", (e) => got.push(e));
    const echoed: unknown[] = [];
    a.on("emote", (e) => echoed.push(e));

    expect(await send(a, "emote", { emote: "fire" })).toEqual({ ok: true });
    expect(await send(a, "emote", { emote: "middle_finger" })).toMatchObject({ ok: false, reason: "Unknown emote" });
    // Someone without a seat isn't even let into a game being played (they'd have to watch).
    expect(await send(outsider, "emote", { emote: "fire" })).toMatchObject({ ok: false, reason: "Not at a table" });
    // burst of 3, then too fast
    await send(a, "emote", { emote: "laugh" });
    await send(a, "emote", { emote: "clap" });
    expect(await send(a, "emote", { emote: "cry" })).toMatchObject({ ok: false, reason: "Too fast" });

    await wait(150);
    expect(got[0]).toEqual({ from_id: "u1", emote: "fire" });
    expect(got).toHaveLength(3);
    expect(echoed).toHaveLength(0); // the sender shows their own emote locally
  });
});
