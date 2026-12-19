// Friends-only tables and invites: who can see and join, invite notifications,
// saying no, and invites being withdrawn when the game starts.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

const emitted = vi.hoisted(() => [] as { to: string; event: string; payload: any }[]);

vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    const userId = req.headers["x-test-user"];
    if (!userId) return res.status(401).json({ error: "Missing authorization token" });
    req.auth = { userId };
    next();
  },
}));
// A full stand-in (not a wrapper): the real module loads the game service, which
// would then keep the real emit functions.
vi.mock("../src/socket/index.js", () => {
  const noop = () => {};
  return {
    initSocket: noop,
    onlineUsers: () => new Map(),
    getIO: () => {
      throw new Error("no sockets in tests");
    },
    emitLobbyUpdate: noop,
    emitRoomUpdate: noop,
    emitRoomPlayers: noop,
    emitGameState: noop,
    isOnScreen: async () => false,
    emitToUser: (to: string, event: string, payload: unknown) => emitted.push({ to, event, payload }),
    emitToRoom: (to: string, event: string, payload: unknown) => emitted.push({ to: `room:${to}`, event, payload }),
  };
});

const { default: app } = await import("../src/app.js");
const { Profile } = await import("../src/models/Profile.js");
const { Room } = await import("../src/models/Room.js");
const { Friendship } = await import("../src/models/Friendship.js");
const { sentForTest } = await import("../src/services/pushService.js");

let mongo: MongoMemoryServer;
let server: http.Server;
let base: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Profile.syncIndexes();
  await Friendship.syncIndexes();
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
  emitted.length = 0;
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  for (const u of ["u1", "u2", "u3", "u4"]) {
    await Profile.create({ clerkUserId: u, username: `P${u.slice(1)}`, pushTokens: [`ExponentPushToken[tok-${u}]`] });
  }
  // u1 and u2 are friends; u3 and u4 are strangers to u1.
  await Friendship.create({ a: "u1", b: "u2", requesterId: "u1", status: "accepted" });
});

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", "x-test-user": user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const friendsTable = async () =>
  (await call("u1", "POST", "/api/rooms", { name: "Friends night", friends_only: true, password: "ignored", username: "P1" })).body.room;

describe("friends-only tables", () => {
  it("are marked, and need no password", async () => {
    const room = await friendsTable();
    expect(room.friends_only).toBe(true);
    expect(room.is_private).toBe(false);
  });

  it("show in the lobby only to the host's friends and invited players", async () => {
    const room = await friendsTable();
    await call("u3", "POST", "/api/rooms", { name: "Open table", username: "P3" });
    const names = async (u: string) => (await call(u, "GET", "/api/rooms")).body.map((r: any) => r.name).sort();
    expect(await names("u1")).toEqual(["Friends night", "Open table"]);
    expect(await names("u2")).toEqual(["Friends night", "Open table"]);
    expect(await names("u3")).toEqual(["Open table"]);
    await call("u1", "POST", `/api/rooms/${room.id}/invite`, { user_ids: ["u3"] });
    expect(await names("u3")).toEqual(["Friends night", "Open table"]);
  });

  it("let friends and invited players join, and turn strangers away", async () => {
    const room = await friendsTable();
    expect((await call("u2", "POST", `/api/rooms/${room.id}/join`, { username: "P2" })).status).toBe(200);
    const stranger = await call("u4", "POST", `/api/rooms/${room.id}/join`, { username: "P4" });
    expect(stranger.status).toBe(403);
    expect(stranger.body.error).toMatch(/friends/);
    await call("u2", "POST", `/api/rooms/${room.id}/invite`, { user_ids: ["u4"] }); // a friend at the table can invite
    expect((await call("u4", "POST", `/api/rooms/${room.id}/join`, { username: "P4" })).status).toBe(200);
  });
});

describe("invites", () => {
  it("push with Join/Decline buttons, high priority, and lapse with the table", async () => {
    const room = await friendsTable();
    await call("u1", "POST", `/api/rooms/${room.id}/invite`, { user_ids: ["u2"] });
    expect(sentForTest).toHaveLength(1);
    const m = sentForTest[0].message;
    expect(m).toMatchObject({
      title: "You're invited",
      body: "P1 invited you to Friends night",
      categoryId: "invite",
      channelId: "invites",
      interruptionLevel: "time-sensitive",
      data: { type: "invite", room_id: room.id },
    });
    expect(m.ttl).toBeGreaterThan(500);
    expect(m.ttl).toBeLessThanOrEqual(600);
    const expires = Date.parse(m.data!.expires_at as string);
    expect(expires - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(emitted.find((e) => e.to === "u2" && e.event === "invite")?.payload).toMatchObject({ friends_only: true, room_id: room.id });
  });

  it("decline tells the table, and only people at the table see who said no", async () => {
    const room = await friendsTable();
    await call("u1", "POST", `/api/rooms/${room.id}/invite`, { user_ids: ["u2", "u3"] });
    expect((await call("u2", "POST", `/api/rooms/${room.id}/invite/decline`)).body.ok).toBe(true);
    expect(emitted.find((e) => e.to === `room:${room.id}` && e.payload?.declined)?.payload.declined).toEqual({ user_id: "u2", username: "P2" });

    const host = (await call("u1", "GET", `/api/rooms/${room.id}`)).body;
    expect(host.invites).toEqual({ invited: ["u3"], declined: ["u2"] });
    expect((await call("u4", "GET", `/api/rooms/${room.id}`)).body.invites).toBeUndefined();

    // Declining twice, or without an invite, does nothing.
    expect((await call("u2", "POST", `/api/rooms/${room.id}/invite/decline`)).body.ok).toBe(false);
    expect((await call("u4", "POST", `/api/rooms/${room.id}/invite/decline`)).body.ok).toBe(false);

    // Asking again clears the "no".
    await call("u1", "POST", `/api/rooms/${room.id}/invite`, { user_ids: ["u2"] });
    expect((await call("u1", "GET", `/api/rooms/${room.id}`)).body.invites).toEqual({ invited: ["u3", "u2"], declined: [] });
  });

  it("are withdrawn from everyone who didn't sit down when the game starts", async () => {
    const room = await friendsTable();
    await call("u1", "POST", `/api/rooms/${room.id}/invite`, { user_ids: ["u2", "u3"] });
    await call("u2", "POST", `/api/rooms/${room.id}/join`, { username: "P2" });
    emitted.length = 0;
    expect((await call("u1", "POST", `/api/rooms/${room.id}/start`)).status).toBe(200);
    const gone = emitted.filter((e) => e.event === "invite:gone");
    expect(gone.map((e) => e.to)).toEqual(["u3"]);
    expect(gone[0].payload).toEqual({ room_id: room.id, reason: "started" });
    // Too late to decline now.
    expect((await call("u3", "POST", `/api/rooms/${room.id}/invite/decline`)).body.ok).toBe(false);
    expect((await Room.findById(room.id))?.status).toBe("playing");
  });
});
