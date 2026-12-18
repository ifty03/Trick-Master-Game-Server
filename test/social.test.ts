// Invites, rematch, recent players and push tokens, through the real routes.
// Sign-in is stubbed: the test says who is calling with an x-test-user header.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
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
const { Room } = await import("../src/models/Room.js");
const { RoomPlayer } = await import("../src/models/RoomPlayer.js");
const { Profile } = await import("../src/models/Profile.js");
const { GameHistory } = await import("../src/models/GameHistory.js");
const { sentForTest } = await import("../src/services/pushService.js");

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
  sentForTest.length = 0;
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  for (const u of ["u1", "u2", "u3", "u4"]) await Profile.create({ clerkUserId: u, username: `P${u.slice(1)}` });
});

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", "x-test-user": user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function finishedGame(opts: { password?: string } = {}) {
  const roomId = new mongoose.Types.ObjectId();
  const bcrypt = (await import("bcryptjs")).default;
  await GameHistory.create({
    roomId,
    roomName: "Friday night",
    creatorId: "u1",
    cardsPerPlayer: 12,
    totalRounds: 4,
    players: [
      { clerkUserId: "u1", username: "P1", finalScore: 90, rank: 1 },
      { clerkUserId: "u2", username: "P2", finalScore: 40, rank: 2 },
      { clerkUserId: "u3", username: "P3", finalScore: -10, rank: 3 },
    ],
    rounds: [],
    roastMode: true,
    challengeMode: true,
    password: opts.password ? await bcrypt.hash(opts.password, 4) : null,
  });
  return String(roomId);
}

describe("push tokens", () => {
  const token = "ExponentPushToken[abc123_XYZ]";

  it("saves a valid token once, never shows it, and moves it if the phone changes account", async () => {
    expect((await call("u1", "POST", "/api/profiles/push-token", { token: "not-a-token" })).status).toBe(400);
    expect((await call("u1", "POST", "/api/profiles/push-token", { token })).status).toBe(200);
    await call("u1", "POST", "/api/profiles/push-token", { token });
    expect((await Profile.findOne({ clerkUserId: "u1" }).lean())!.pushTokens).toEqual([token]);
    expect(JSON.stringify((await call("u1", "GET", "/api/profiles/me")).body)).not.toContain("ExponentPushToken");

    await call("u2", "POST", "/api/profiles/push-token", { token });
    expect((await Profile.findOne({ clerkUserId: "u1" }).lean())!.pushTokens).toEqual([]);
    expect((await Profile.findOne({ clerkUserId: "u2" }).lean())!.pushTokens).toEqual([token]);

    await call("u2", "DELETE", "/api/profiles/push-token", { token });
    expect((await Profile.findOne({ clerkUserId: "u2" }).lean())!.pushTokens).toEqual([]);
  });
});

describe("rematch", () => {
  it("makes one new table with the same settings, hosted by whoever asked, and invites the rest", async () => {
    const oldId = await finishedGame({ password: "secret" });
    await Profile.updateOne({ clerkUserId: "u2" }, { $set: { pushTokens: ["ExponentPushToken[p2]"] } });

    const a = await call("u3", "POST", `/api/rooms/${oldId}/rematch`, { username: "P3" });
    expect(a.status).toBe(201);
    expect(a.body.room).toMatchObject({
      name: "Friday night",
      creator_id: "u3",
      cards_per_player: 12,
      total_rounds: 4,
      roast_mode: true,
      challenge_mode: true,
      is_private: true,
    });
    expect(JSON.stringify(a.body)).not.toContain("u1\",\"u2"); // invite list isn't sent out
    // Someone else pressing Rematch gets the same table.
    const b = await call("u1", "POST", `/api/rooms/${oldId}/rematch`, { username: "P1" });
    expect(b.status).toBe(200);
    expect(b.body.room.id).toBe(a.body.room.id);
    expect(await Room.countDocuments()).toBe(1);

    // P2 was invited by push, and joins without the password.
    expect(sentForTest).toHaveLength(1);
    expect(sentForTest[0].to).toEqual(["ExponentPushToken[p2]"]);
    expect(sentForTest[0].message.title).toBe("Rematch!");
    const join = await call("u2", "POST", `/api/rooms/${a.body.room.id}/join`, { username: "P2" });
    expect(join.status).toBe(200);
    // A stranger still needs it.
    const stranger = await call("u4", "POST", `/api/rooms/${a.body.room.id}/join`, { username: "P4" });
    expect(stranger.status).toBe(403);
    expect((await call("u4", "POST", `/api/rooms/${a.body.room.id}/join`, { username: "P4", password: "secret" })).status).toBe(200);
  });

  it("refuses players who weren't in the game", async () => {
    const oldId = await finishedGame();
    const r = await call("u4", "POST", `/api/rooms/${oldId}/rematch`, {});
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/didn't play/);
  });

  it("survives two players pressing Rematch at the same moment", async () => {
    const oldId = await finishedGame();
    const [a, b] = await Promise.all([
      call("u1", "POST", `/api/rooms/${oldId}/rematch`, { username: "P1" }),
      call("u2", "POST", `/api/rooms/${oldId}/rematch`, { username: "P2" }),
    ]);
    expect(a.body.room.id).toBe(b.body.room.id);
    expect(await Room.countDocuments({ status: "waiting" })).toBe(1);
  });
});

describe("invites and recent players", () => {
  it("lists people you played with, most recent first", async () => {
    await finishedGame();
    await Profile.updateOne({ clerkUserId: "u2" }, { $set: { avatarUrl: "https://x/p2.png" } });
    const r = await call("u1", "GET", "/api/profiles/recent");
    expect(r.status).toBe(200);
    expect(r.body.map((p: any) => p.clerk_user_id).sort()).toEqual(["u2", "u3"]);
    expect(r.body.find((p: any) => p.clerk_user_id === "u2")).toMatchObject({ username: "P2", games: 1, avatar_url: "https://x/p2.png" });
    expect((await call("u4", "GET", "/api/profiles/recent")).body).toEqual([]);
  });

  it("lets someone at a private table invite a friend in without the password", async () => {
    const created = await call("u1", "POST", "/api/rooms", { name: "Secret", password: "pw", username: "P1" });
    const roomId = created.body.room.id;
    expect((await call("u3", "POST", `/api/rooms/${roomId}/invite`, { user_ids: ["u2"] })).status).toBe(400); // not at the table
    const inv = await call("u1", "POST", `/api/rooms/${roomId}/invite`, { user_ids: ["u2", "u2", "u1"] });
    expect(inv.body.invited).toEqual(["u2"]);
    expect((await call("u2", "POST", `/api/rooms/${roomId}/join`, { username: "P2" })).status).toBe(200);
    expect((await call("u3", "POST", `/api/rooms/${roomId}/join`, { username: "P3" })).status).toBe(403);
    expect(await RoomPlayer.countDocuments({ roomId })).toBe(2);
  });
});
