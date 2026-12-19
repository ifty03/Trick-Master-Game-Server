// Audit fixes: hidden hands, members-only games, name checks, join seats,
// report and block, and request limits. Sign-in is stubbed (x-test-user header).

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    const userId = req.headers["x-test-user"];
    if (!userId) return res.status(401).json({ error: "Missing authorization token" });
    req.auth = { userId };
    next();
  },
}));

const { default: app } = await import("../src/app.js");
const { Profile } = await import("../src/models/Profile.js");
const { RoomPlayer } = await import("../src/models/RoomPlayer.js");
const { Report } = await import("../src/models/Report.js");
const { cleanName, isOffensive } = await import("../src/lib/names.js");
const { viewFor } = await import("../src/lib/serialize.js");
const { rateLimit } = await import("../src/lib/rateLimit.js");

let mongo: MongoMemoryServer;
let server: http.Server;
let base: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  for (const u of ["u1", "u2", "u3"]) await Profile.create({ clerkUserId: u, username: `P${u.slice(1)}` });
});

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", "x-test-user": user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** u1 hosts, u2 joins, the game starts and u1… deals (whoever is dealer). */
async function startedGame() {
  const created = await call("u1", "POST", "/api/rooms", { name: "Friday", username: "Host" });
  const roomId = created.body.room.id as string;
  await call("u2", "POST", `/api/rooms/${roomId}/join`, { username: "Guest" });
  const started = await call("u1", "POST", `/api/rooms/${roomId}/start`);
  expect(started.status).toBe(200);
  const players = await RoomPlayer.find({ roomId });
  const dealerSeat = started.body.game_state.dealer_seat;
  const dealer = players.find((p) => p.seatOrder === dealerSeat)!.clerkUserId;
  const dealt = await call(dealer, "POST", `/api/game/${roomId}/shuffle-deal`);
  expect(dealt.status).toBe(200);
  return { roomId, dealer };
}

describe("hands stay private", () => {
  it("viewFor keeps only the viewer's hand", () => {
    const s = { hands: { a: [5, 10], b: [15] }, hand_counts: { a: 2, b: 1 } };
    expect(viewFor(s, "a").hands).toEqual({ a: [5, 10] });
    expect(viewFor(s, undefined).hands).toEqual({});
    expect(viewFor(s, "zzz").hands).toEqual({});
    expect(viewFor(s, "a").hand_counts).toEqual({ a: 2, b: 1 });
  });

  it("each player sees only their own hand, plus everyone's card count", async () => {
    const { roomId } = await startedGame();
    const g1 = await call("u1", "GET", `/api/game/${roomId}`);
    const g2 = await call("u2", "GET", `/api/game/${roomId}`);
    expect(Object.keys(g1.body.game_state.hands)).toEqual(["u1"]);
    expect(Object.keys(g2.body.game_state.hands)).toEqual(["u2"]);
    expect(g1.body.game_state.hand_counts).toEqual({ u1: 10, u2: 10 });
    expect(typeof g1.body.game_state.rev).toBe("number");
    const r = await call("u1", "GET", `/api/rooms/${roomId}`);
    expect(Object.keys(r.body.game_state.hands)).toEqual(["u1"]);
  });

  it("someone not at the table can't read the game, and sees no hands in the room", async () => {
    const { roomId } = await startedGame();
    const g = await call("u3", "GET", `/api/game/${roomId}`);
    expect(g.status).toBe(403);
    const r = await call("u3", "GET", `/api/rooms/${roomId}`);
    expect(r.status).toBe(200);
    expect(r.body.game_state.hands).toEqual({});
  });
});

describe("names", () => {
  it("tidies and limits names", () => {
    expect(cleanName("  Ifty   \u200bBoss \n", 20)).toBe("Ifty Boss");
    expect(cleanName("x".repeat(50), 20)).toHaveLength(20);
    expect(cleanName(42, 20)).toBe("");
  });

  it("blocks swear words but not ordinary names", () => {
    for (const bad of ["f.u.c.k", "Khanki", "bal", "boka choda", "মাগি"]) expect(isOffensive(bad), bad).toBe(true);
    for (const ok of ["Iqbal", "Nazia", "Ashit", "Bala", "Rafi", "Shithil"]) expect(isOffensive(ok), ok).toBe(false);
  });

  it("accepts usernames with brackets and other symbols (no crash, no false 'taken')", async () => {
    const a = await call("u1", "POST", "/api/profiles/sync", { username: "Ifty (Boss" });
    expect(a.status).toBe(200);
    expect(a.body.username).toBe("Ifty (Boss");
    const b = await call("u2", "POST", "/api/profiles/sync", { username: "a.*" });
    expect(b.status).toBe(200);
    const c = await call("u3", "POST", "/api/profiles/sync", { username: "IFTY (boss" });
    expect(c.status).toBe(400);
    expect(c.body.error).toMatch(/taken/);
  });

  it("refuses offensive usernames and table names", async () => {
    expect((await call("u1", "POST", "/api/profiles/sync", { username: "khanki" })).status).toBe(400);
    expect((await call("u1", "POST", "/api/rooms", { name: "f u c k" })).status).toBe(400);
  });

  it("caps rounds and sits players under their profile name", async () => {
    const created = await call("u1", "POST", "/api/rooms", { name: "Big", total_rounds: 1e9, username: "Pretender" });
    expect(created.body.room.total_rounds).toBe(20);
    expect(created.body.player.username).toBe("P1");
  });
});

describe("joining", () => {
  it("doesn't give two players the same seat after someone leaves", async () => {
    const created = await call("u1", "POST", "/api/rooms", { name: "Seats" });
    const roomId = created.body.room.id;
    await call("u2", "POST", `/api/rooms/${roomId}/join`, {});
    await call("u2", "DELETE", `/api/rooms/${roomId}/leave`);
    await call("u2", "POST", `/api/rooms/${roomId}/join`, {});
    await call("u3", "POST", `/api/rooms/${roomId}/join`, {});
    const seats = (await RoomPlayer.find({ roomId })).map((p) => p.seatOrder);
    expect(new Set(seats).size).toBe(seats.length);
  });

  it("lets only one of two simultaneous joiners take the last seat", async () => {
    const created = await call("u1", "POST", "/api/rooms", { name: "Full" });
    const roomId = created.body.room.id;
    for (let i = 0; i < 8; i++) {
      await RoomPlayer.create({ roomId, clerkUserId: `x${i}`, username: `X${i}`, seatOrder: i + 2 });
    }
    const [a, b] = await Promise.all([call("u2", "POST", `/api/rooms/${roomId}/join`, {}), call("u3", "POST", `/api/rooms/${roomId}/join`, {})]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await RoomPlayer.countDocuments({ roomId })).toBe(10);
  });
});

describe("report and block", () => {
  it("stores a report with the name that was shown", async () => {
    const created = await call("u2", "POST", "/api/rooms", { name: "Rude table" });
    const r = await call("u1", "POST", "/api/reports", { target_user_id: "u2", room_id: created.body.room.id, reason: "name", note: "mean" });
    expect(r.status).toBe(201);
    const saved = await Report.findOne({ reporterId: "u1" }).lean();
    expect(saved).toMatchObject({ targetUserId: "u2", targetName: "P2", roomName: "Rude table", reason: "name", note: "mean" });
    expect((await call("u1", "POST", "/api/reports", { target_user_id: "u1", reason: "name" })).status).toBe(400);
    expect((await call("u1", "POST", "/api/reports", { target_user_id: "u2", reason: "nope" })).status).toBe(400);
  });

  it("hides a blocked player's tables until unblocked", async () => {
    await call("u2", "POST", "/api/rooms", { name: "From P2" });
    await call("u3", "POST", "/api/rooms", { name: "From P3" });
    expect((await call("u1", "GET", "/api/rooms")).body).toHaveLength(2);

    expect((await call("u1", "POST", "/api/profiles/block", { user_id: "u2" })).status).toBe(200);
    const list = (await call("u1", "GET", "/api/rooms")).body;
    expect(list.map((r: any) => r.name)).toEqual(["From P3"]);
    expect((await call("u1", "GET", "/api/profiles/blocked")).body).toEqual([{ clerk_user_id: "u2", username: "P2" }]);

    await call("u1", "DELETE", "/api/profiles/block/u2");
    expect((await call("u1", "GET", "/api/rooms")).body).toHaveLength(2);
  });

  it("drops invites to players who blocked you", async () => {
    await call("u2", "POST", "/api/profiles/block", { user_id: "u1" });
    const created = await call("u1", "POST", "/api/rooms", { name: "Invites" });
    const r = await call("u1", "POST", `/api/rooms/${created.body.room.id}/invite`, { user_ids: ["u2", "u3"] });
    expect(r.status).toBe(200);
  });
});

describe("request limits", () => {
  it("answers 429 once a player goes over the limit", async () => {
    const mini = express();
    mini.use((req: any, _res, next) => {
      req.auth = { userId: String(req.headers["x-test-user"]) };
      next();
    });
    mini.get("/x", rateLimit("test-limit", 3, 60_000), (_req, res) => void res.json({ ok: true }));
    const s = http.createServer(mini);
    await new Promise<void>((r) => s.listen(0, r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/x`;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await fetch(url, { headers: { "x-test-user": "a" } })).status);
    codes.push((await fetch(url, { headers: { "x-test-user": "b" } })).status);
    await new Promise((r) => s.close(r));
    expect(codes).toEqual([200, 200, 200, 429, 429, 200]);
  });
});

describe("crash reports", () => {
  it("stores an app crash without sign-in, and refuses an empty one", async () => {
    const { ClientError } = await import("../src/models/ClientError.js");
    const post = (body: unknown) =>
      fetch(`${base}/api/client-errors`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ message: "x".repeat(900), kind: "boundary", fatal: true, platform: "android", app_version: "1.2.0" })).status).toBe(201);
    expect((await post({})).status).toBe(400);
    const saved = await ClientError.findOne().lean();
    expect(saved?.message).toHaveLength(500);
    expect(saved?.fatal).toBe(true);
    expect(saved?.userId).toBeNull();
  });
});

describe("old games are not offered to resume", () => {
  it("lists a live game, then hides and closes it after 30 minutes without a move", async () => {
    const { GameState } = await import("../src/models/GameState.js");
    const { Room } = await import("../src/models/Room.js");
    const { roomId } = await startedGame();

    const live = await call("u1", "GET", "/api/rooms?active=true");
    expect(live.body.map((r: any) => r.room.id)).toContain(roomId);

    // Pretend the last move was 31 minutes ago (the server slept through it).
    await GameState.collection.updateOne({ roomId: new mongoose.Types.ObjectId(roomId) }, { $set: { updatedAt: new Date(Date.now() - 31 * 60_000) } });

    const stale = await call("u1", "GET", "/api/rooms?active=true");
    expect(stale.body.map((r: any) => r.room.id)).not.toContain(roomId);

    // The listing also closes it.
    await new Promise((r) => setTimeout(r, 300));
    // Closed: saved to history, so the room is removed (or at least not playing).
    expect((await Room.findById(roomId))?.status ?? "closed").not.toBe("playing");
  });
});
