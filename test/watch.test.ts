// Spectator mode: who may watch which game, the live games list, what a
// spectator sees (never a hand), the host's switch and the rematch seat offer.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

const emitted = vi.hoisted(() => [] as { to: string; event: string; payload: any }[]);
const ended = vi.hoisted(() => [] as { roomId: string; reason: string }[]);

vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    const userId = req.headers["x-test-user"];
    if (!userId) return res.status(401).json({ error: "Missing authorization token" });
    req.auth = { userId };
    next();
  },
}));
vi.mock("../src/socket/index.js", () => {
  const noop = () => {};
  return {
    initSocket: noop,
    onlineUsers: () => new Map(),
    getIO: () => {
      throw new Error("no sockets in tests");
    },
    emitLobbyUpdate: noop,
    emitRoomUpdate: (to: string, payload: unknown) => emitted.push({ to: `room:${to}`, event: "room:updated", payload }),
    emitRoomPlayers: noop,
    emitGameState: noop,
    emitSpectators: noop,
    endWatching: async (roomId: string, reason: string) => {
      ended.push({ roomId, reason });
    },
    isOnScreen: async () => false,
    emitToUser: (to: string, event: string, payload: unknown) => emitted.push({ to, event, payload }),
    emitToRoom: (to: string, event: string, payload: unknown) => emitted.push({ to: `room:${to}`, event, payload }),
  };
});

const { default: app } = await import("../src/app.js");
const { Profile } = await import("../src/models/Profile.js");
const { Room } = await import("../src/models/Room.js");
const { GameHistory } = await import("../src/models/GameHistory.js");
const { Friendship } = await import("../src/models/Friendship.js");
const watch = await import("../src/services/watchService.js");
const roomService = await import("../src/services/roomService.js");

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
  emitted.length = 0;
  ended.length = 0;
  watch.clearWatchers();
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  for (const u of ["u1", "u2", "u3", "u4", "u5"]) await Profile.create({ clerkUserId: u, username: `P${u.slice(1)}` });
  // u3 is u2's friend; u4 and u5 know nobody.
  await Friendship.create({ a: "u2", b: "u3", requesterId: "u2", status: "accepted" });
});

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", "x-test-user": user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** u1 hosts, u2 sits down, the game starts. */
async function startedGame(opts: Record<string, unknown> = {}) {
  const room = (await call("u1", "POST", "/api/rooms", { name: "Evening game", username: "P1", ...opts })).body.room;
  expect((await call("u2", "POST", `/api/rooms/${room.id}/join`, { username: "P2", password: opts.password })).status).toBe(200);
  expect((await call("u1", "POST", `/api/rooms/${room.id}/start`)).status).toBe(200);
  return room as { id: string; short_id: string };
}

describe("watching a game", () => {
  it("shows a spectator the table but nobody's hand", async () => {
    const room = await startedGame();
    const res = await call("u4", "GET", `/api/rooms/${room.id}/watch`);
    expect(res.status).toBe(200);
    expect(res.body.players.map((p: any) => p.clerk_user_id).sort()).toEqual(["u1", "u2"]);
    expect(res.body.game_state.hands).toEqual({});
    expect(Object.values(res.body.game_state.hand_counts ?? {}).every((n) => typeof n === "number")).toBe(true);
    expect(res.body.room.allow_spectators).toBe(true);
  });

  it("sends players back to their seat, and refuses games not being played", async () => {
    const room = await startedGame();
    expect((await call("u2", "GET", `/api/rooms/${room.id}/watch`)).body.code).toBe("seated");
    const waiting = (await call("u1", "POST", "/api/rooms", { name: "Later", username: "P1" })).body.room;
    expect((await call("u4", "GET", `/api/rooms/${waiting.id}/watch`)).body.code).toBe("not_started");
    expect((await call("u4", "GET", `/api/rooms/${new mongoose.Types.ObjectId()}/watch`)).status).toBe(404);
  });

  it("lets only friends of a player, or people with the code, watch a private game", async () => {
    const room = await startedGame({ password: "secret1" });
    expect((await call("u4", "GET", `/api/rooms/${room.id}/watch`)).body.code).toBe("private");
    expect((await call("u3", "GET", `/api/rooms/${room.id}/watch`)).status).toBe(200);
    expect((await call("u4", "GET", `/api/rooms/${room.id}/watch?code=${room.short_id.toLowerCase()}`)).status).toBe(200);
    expect((await call("u4", "GET", `/api/rooms/${room.id}/watch?code=WRONG1`)).body.code).toBe("private");
  });

  it("never shows a private table's code to outsiders (it would let them watch)", async () => {
    const room = (await call("u1", "POST", "/api/rooms", { name: "Locked", username: "P1", password: "secret1" })).body.room;
    const listed = async (u: string) => (await call(u, "GET", "/api/rooms")).body.find((r: any) => r.id === room.id);
    expect((await listed("u4")).short_id).toBeNull();
    expect((await listed("u1")).short_id).toBe(room.short_id);
    expect((await call("u4", "GET", `/api/rooms/${room.id}`)).body.room.short_id).toBeNull();
    await call("u2", "POST", `/api/rooms/${room.id}/join`, { username: "P2", password: "secret1" });
    expect((await call("u2", "GET", `/api/rooms/${room.id}`)).body.room.short_id).toBe(room.short_id);
    // Open tables keep their code in the lobby.
    const open = (await call("u3", "POST", "/api/rooms", { name: "Open", username: "P3" })).body.room;
    expect((await call("u4", "GET", "/api/rooms")).body.find((r: any) => r.id === open.id).short_id).toBe(open.short_id);
  });

  it("keeps out someone a player blocked", async () => {
    const room = await startedGame();
    await Profile.updateOne({ clerkUserId: "u2" }, { $push: { blockedIds: "u4" } });
    expect((await call("u4", "GET", `/api/rooms/${room.id}/watch`)).body.code).toBe("private");
    expect((await call("u5", "GET", `/api/rooms/${room.id}/watch`)).status).toBe(200);
  });

  it("stops at 20 spectators (someone already watching can reload)", async () => {
    const room = await startedGame();
    for (let i = 0; i < watch.MAX_SPECTATORS; i++) watch.addWatcher(room.id, i === 0 ? "u5" : `w${i}`);
    expect((await call("u4", "GET", `/api/rooms/${room.id}/watch`)).body.code).toBe("full");
    expect((await call("u5", "GET", `/api/rooms/${room.id}/watch`)).status).toBe(200);
    watch.removeWatcher(room.id, "w1");
    expect((await call("u4", "GET", `/api/rooms/${room.id}/watch`)).status).toBe(200);
  });
});

describe("the host's switch", () => {
  it("turns watching off (sending spectators away) and on again; only the host can", async () => {
    const room = await startedGame();
    expect((await call("u2", "POST", `/api/rooms/${room.id}/spectators`, { allowed: false })).status).toBe(403);
    const off = await call("u1", "POST", `/api/rooms/${room.id}/spectators`, { allowed: false });
    expect(off.body.room.allow_spectators).toBe(false);
    expect(ended).toEqual([{ roomId: room.id, reason: "host" }]);
    expect(emitted.some((e) => e.event === "room:updated" && e.payload.allow_spectators === false)).toBe(true);
    expect((await call("u4", "GET", `/api/rooms/${room.id}/watch`)).body.code).toBe("off");
    expect((await call("u4", "GET", "/api/rooms/live")).body.tables).toEqual([]);
    await call("u1", "POST", `/api/rooms/${room.id}/spectators`, { allowed: true });
    expect((await call("u4", "GET", `/api/rooms/${room.id}/watch`)).status).toBe(200);
  });
});

describe("live games", () => {
  it("lists open games, and private ones only to friends of a player", async () => {
    const open = await startedGame();
    const room = (await call("u4", "POST", "/api/rooms", { name: "Locked", username: "P4", password: "secret1" })).body.room;
    await call("u3", "POST", `/api/rooms/${room.id}/join`, { username: "P3", password: "secret1" });
    await call("u4", "POST", `/api/rooms/${room.id}/start`);
    watch.addWatcher(open.id, "u5");

    const forU5 = (await call("u5", "GET", "/api/rooms/live")).body.tables;
    expect(forU5.map((t: any) => t.name)).toEqual(["Evening game"]);
    expect(forU5[0]).toMatchObject({ spectators: 1, is_private: false, friends: 0, round: 1 });
    expect(forU5[0]).not.toHaveProperty("short_id");

    // u2 is u3's friend: their private game is listed first.
    const forU2 = (await call("u2", "GET", "/api/rooms/live")).body.tables;
    expect(forU2.map((t: any) => t.name)).toEqual(["Locked"]);
    expect(forU2[0].players.find((p: any) => p.clerk_user_id === "u3").friend).toBe(true);
    // Your own game isn't listed for you.
    expect((await call("u1", "GET", "/api/rooms/live")).body.tables).toEqual([]);
  });

  it("leaves out practice games", async () => {
    await call("u4", "POST", "/api/rooms/practice", { username: "P4", bots: 2 });
    expect((await call("u5", "GET", "/api/rooms/live")).body.tables).toEqual([]);
  });
});

describe("friends' games", () => {
  it("say whether they can be watched", async () => {
    const room = await startedGame();
    const u2 = async () => (await call("u3", "GET", "/api/friends")).body.friends.find((f: any) => f.clerk_user_id === "u2");
    expect((await u2()).activity).toMatchObject({ kind: "playing", room_id: room.id, watchable: true });
    await call("u1", "POST", `/api/rooms/${room.id}/spectators`, { allowed: false });
    expect((await u2()).activity.watchable).toBe(false);
  });
});

describe("rematch", () => {
  it("of a friends-only game stays friends-only, and keeps spectators off", async () => {
    const room = await Room.create({ name: "Close friends", creatorId: "u1", status: "finished", shortId: "FRND01" });
    await GameHistory.create({
      roomId: room._id,
      roomName: "Close friends",
      creatorId: "u1",
      cardsPerPlayer: 5,
      totalRounds: 1,
      friendsOnly: true,
      allowSpectators: false,
      players: [
        { clerkUserId: "u1", username: "P1", finalScore: 10, rank: 1 },
        { clerkUserId: "u2", username: "P2", finalScore: 5, rank: 2 },
      ],
    });
    const { room: next } = await roomService.rematch(String(room._id), "u2", "P2");
    expect(next.friendsOnly).toBe(true);
    expect(next.allowSpectators).toBe(false);
    // Not in a stranger's lobby.
    expect((await call("u5", "GET", "/api/rooms")).body.some((r: any) => r.id === String(next._id))).toBe(false);
  });

  it("offers spectators a seat (no password needed)", async () => {
    const room = await Room.create({ name: "Done", creatorId: "u1", status: "finished", password: "hash", shortId: "DONE01" });
    await GameHistory.create({
      roomId: room._id,
      roomName: "Done",
      creatorId: "u1",
      cardsPerPlayer: 5,
      totalRounds: 1,
      players: [
        { clerkUserId: "u1", username: "P1", finalScore: 10, rank: 1 },
        { clerkUserId: "u2", username: "P2", finalScore: 5, rank: 2 },
      ],
    });
    watch.addWatcher(String(room._id), "u4");
    watch.addWatcher(String(room._id), "u5");
    await Profile.updateOne({ clerkUserId: "u5" }, { $push: { blockedIds: "u1" } });
    const { room: next } = await roomService.rematch(String(room._id), "u1", "P1");
    expect([...next.invitedIds].sort()).toEqual(["u2", "u4"]);
    expect(emitted.some((e) => e.to === `room:${room._id}` && e.event === "rematch")).toBe(true);
  });
});
