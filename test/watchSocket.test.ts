// Spectators over real sockets: the game state they get (no hands), the
// spectator count, cheering, and being sent away when the host says so.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { io as connect, type Socket } from "socket.io-client";

// Sign-in tokens in these tests are just "user:<id>".
vi.mock("../src/lib/verifyToken.js", () => ({
  userIdFromToken: async (token: string) => (token.startsWith("user:") ? token.slice(5) : null),
}));
const { endWatching, initSocket } = await import("../src/socket/index.js");
import { Room } from "../src/models/Room.js";
import { RoomPlayer } from "../src/models/RoomPlayer.js";
import { Profile } from "../src/models/Profile.js";
import * as svc from "../src/services/gameService.js";
import { clearWatchers, spectatorCount } from "../src/services/watchService.js";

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
  await new Promise((r) => setTimeout(r, 300));
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  sockets.splice(0).forEach((s) => s.disconnect());
  await new Promise((r) => setTimeout(r, 100));
  clearWatchers();
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  for (const u of ["u1", "u2", "w1", "w2"]) await Profile.create({ clerkUserId: u, username: `N${u}` });
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokenFor = (userId: string) => `user:${userId}`;

function open(userId?: string): Promise<Socket> {
  return new Promise((resolve) => {
    const s = connect(url, { transports: ["websocket"], forceNew: true, auth: userId ? { token: tokenFor(userId), v: 1 } : {} });
    sockets.push(s);
    s.on("connect", () => resolve(s));
  });
}

type Ack = { ok: boolean; reason?: string; code?: string; spectators?: number };
const send = (s: Socket, event: string, payload: unknown) =>
  new Promise<Ack>((resolve) => s.emit(event, payload, (res: Ack) => resolve(res)));

/** Take a seat's place at the table: the game arrives once the join is done, however long that takes. */
async function joinAs(s: Socket, roomId: string, userId: string) {
  const joined = new Promise((r) => s.once("game:state", r));
  s.emit("join:room", { roomId, userId });
  await joined;
}
/** Wait until this holds, instead of guessing how long a busy machine needs. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 20 });

async function newGame() {
  const room = await Room.create({ name: "Watched", creatorId: "u1", status: "waiting", cardsPerPlayer: 2, totalRounds: 1 });
  const roomId = String(room._id);
  for (let i = 1; i <= 2; i++) await RoomPlayer.create({ roomId, clerkUserId: `u${i}`, username: `P${i}`, seatOrder: i });
  await svc.startGame(roomId, "u1");
  return roomId;
}

describe("spectators over sockets", () => {
  it("get the table without hands, and the players see the count", async () => {
    const roomId = await newGame();
    const player = await open("u1");
    await joinAs(player, roomId, "u1");
    const counts: number[] = [];
    player.on("spectators", (e) => counts.push(e.count));

    const w = await open("w1");
    const states: any[] = [];
    w.on("game:state", (g) => states.push(g));
    const ack = await send(w, "watch:room", { roomId });
    expect(ack).toMatchObject({ ok: true, spectators: 1 });
    await until(() => expect(states.length).toBeGreaterThan(0));
    expect(states[0].hands).toEqual({});
    await until(() => expect(counts).toEqual([1]));

    // Game updates reach the spectator, still without hands.
    states.length = 0;
    const gs = await svc.getGameState(roomId);
    const { emitGameState } = await import("../src/socket/index.js");
    emitGameState(roomId, gs!);
    await until(() => expect(states.length).toBe(1));
    expect(states[0].hands).toEqual({});

    w.disconnect();
    await until(() => expect(counts).toEqual([1, 0]));
    expect(spectatorCount(roomId)).toBe(0);
  });

  it("can't take part: no seat, no emotes, and plain join:room is refused", async () => {
    const roomId = await newGame();
    const w = await open("w1");
    const refused: unknown[] = [];
    w.on("watch:required", (e) => refused.push(e));
    w.emit("join:room", { roomId, userId: "w1" });
    await until(() => expect(refused).toEqual([{ room_id: roomId }]));

    await send(w, "watch:room", { roomId });
    expect(await send(w, "emote", { emote: "fire" })).toMatchObject({ ok: false });
    // Claiming to be a player doesn't work on a signed-in socket.
    expect((await send(w, "watch:room", { roomId, userId: "u1" })).ok).toBe(false);
  });

  it("cheer, rate-limited, and only while watching", async () => {
    const roomId = await newGame();
    const player = await open("u1");
    await joinAs(player, roomId, "u1");
    const cheers: unknown[] = [];
    player.on("watch:react", (e) => cheers.push(e));
    const w = await open("w1");
    expect((await send(w, "watch:react", { emote: "clap" })).reason).toBe("Not watching");
    await send(w, "watch:room", { roomId });
    expect(await send(w, "watch:react", { emote: "clap" })).toEqual({ ok: true });
    expect((await send(w, "watch:react", { emote: "nope" })).reason).toBe("Unknown emote");
    await send(w, "watch:react", { emote: "fire" });
    await send(w, "watch:react", { emote: "laugh" });
    expect((await send(w, "watch:react", { emote: "fire" })).reason).toBe("Too fast");
    await until(() => expect(cheers).toHaveLength(3));
    expect(cheers[0]).toEqual({ emote: "clap", name: "Nw1" });
    // A player can't use the spectators' cheer.
    expect((await send(player, "watch:react", { emote: "clap" })).ok).toBe(false);
  });

  it("are sent away when the host turns watching off", async () => {
    const roomId = await newGame();
    const w = await open("w1");
    const w2 = await open("w2");
    const gone: unknown[] = [];
    w.on("watch:ended", (e) => gone.push(e));
    await send(w, "watch:room", { roomId });
    await send(w2, "watch:room", { roomId });
    expect(spectatorCount(roomId)).toBe(2);
    await endWatching(roomId, "host");
    await until(() => expect(gone).toEqual([{ room_id: roomId, reason: "host" }]));
    expect(spectatorCount(roomId)).toBe(0);
    // No more game updates for them.
    const states: unknown[] = [];
    w.on("game:state", (g) => states.push(g));
    const { emitGameState } = await import("../src/socket/index.js");
    emitGameState(roomId, (await svc.getGameState(roomId))!);
    await wait(100);
    expect(states).toEqual([]);
  });

  it("never send a signed-in player to watch their own game, even if the app didn't say who it is", async () => {
    const roomId = await newGame();
    const p = await open("u1");
    const refused: unknown[] = [];
    const states: any[] = [];
    p.on("watch:required", (e) => refused.push(e));
    p.on("game:state", (g) => states.push(g));
    p.emit("join:room", roomId);
    await until(() => expect(states).toHaveLength(1));
    expect(refused).toEqual([]);
    // It counts as the player: only players can send emotes.
    expect(await send(p, "emote", { emote: "fire" })).toEqual({ ok: true });
  });

  it("need a signed-in app", async () => {
    const roomId = await newGame();
    const anon = await open();
    expect(await send(anon, "watch:room", { roomId, userId: "w1" })).toMatchObject({ ok: false, code: "private" });
  });
});
