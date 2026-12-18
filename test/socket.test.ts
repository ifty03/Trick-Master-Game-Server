// Real socket connections: dropping the connection marks the player away, and
// reconnecting gives them their seat back.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { io as connect, type Socket } from "socket.io-client";
import { initSocket } from "../src/socket/index.js";
import { Room } from "../src/models/Room.js";
import { RoomPlayer } from "../src/models/RoomPlayer.js";
import * as svc from "../src/services/gameService.js";

let mongo: MongoMemoryServer;
let server: http.Server;
let url: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  server = http.createServer();
  initSocket(server);
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await wait(50);
  }
  throw new Error("condition not met in time");
}

function join(roomId: string, userId: string): Promise<Socket> {
  return new Promise((resolve) => {
    const s = connect(url, { transports: ["websocket"], forceNew: true });
    s.on("connect", () => {
      s.emit("join:room", { roomId, userId });
      resolve(s);
    });
  });
}

const status = async (roomId: string, u: string) =>
  (await RoomPlayer.findOne({ roomId, clerkUserId: u }))!.status;

describe("socket presence", () => {
  it("marks a dropped player away and brings them back on reconnect", async () => {
    const room = await Room.create({ name: "S", creatorId: "u1", status: "waiting", cardsPerPlayer: 2, totalRounds: 1 });
    const roomId = String(room._id);
    for (let i = 1; i <= 3; i++) await RoomPlayer.create({ roomId, clerkUserId: `u${i}`, username: `P${i}`, seatOrder: i });
    await svc.startGame(roomId, "u1");

    const states: unknown[] = [];
    const watcher = await join(roomId, "u1");
    watcher.on("room:players", (p) => states.push(p));

    const s2 = await join(roomId, "u2");
    await wait(200);
    s2.disconnect();
    await until(async () => (await status(roomId, "u2")) === "away");
    await until(async () => states.length > 0); // others were told

    const back = await join(roomId, "u2");
    await until(async () => (await status(roomId, "u2")) === "online");

    // A second tab for the same user doesn't mark them away when one closes
    const extra = await join(roomId, "u2");
    await wait(150);
    extra.disconnect();
    await wait(300);
    expect(await status(roomId, "u2")).toBe("online");

    back.disconnect();
    watcher.disconnect();
    // Let the server finish its disconnect handlers before the database closes.
    await until(async () => (await status(roomId, "u1")) === "away");
    await until(async () => (await status(roomId, "u2")) === "away");
  });
});
