// Friends: requests, accepting, declining, limits, blocking, search and what
// friends are doing, through the real routes. Sign-in is stubbed with x-test-user.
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
const { Profile } = await import("../src/models/Profile.js");
const { Friendship } = await import("../src/models/Friendship.js");
const { Room } = await import("../src/models/Room.js");
const { RoomPlayer } = await import("../src/models/RoomPlayer.js");
const { GameState } = await import("../src/models/GameState.js");
const { sentForTest } = await import("../src/services/pushService.js");
const { DAILY_REQUESTS, normalizeCode } = await import("../src/services/friendService.js");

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
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  for (const u of ["u1", "u2", "u3", "u4"]) {
    await Profile.create({ clerkUserId: u, username: `Player${u.slice(1)}`, pushTokens: [`ExponentPushToken[tok-${u}]`] });
  }
});

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", "x-test-user": user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const codeOf = async (u: string) => (await call(u, "GET", "/api/friends")).body.code as string;

async function befriend(x: string, y: string) {
  await call(x, "POST", "/api/friends/requests", { user_id: y });
  const req = (await call(y, "GET", "/api/friends")).body.incoming[0];
  await call(y, "POST", `/api/friends/requests/${req.id}/accept`);
}

/** Pushes go out in the background (they never hold up the answer): wait for one. */
async function pushed(ms = 2000) {
  const until = Date.now() + ms;
  while (!sentForTest.length && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
}

describe("friend codes", () => {
  it("gives each player a stable six-character code", async () => {
    const a = await codeOf("u1");
    expect(a).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(await codeOf("u1")).toBe(a);
    expect(await codeOf("u2")).not.toBe(a);
  });

  it("accepts codes typed with spaces, dashes or lower case", () => {
    expect(normalizeCode("k7m-2qx")).toBe("K7M2QX");
    expect(normalizeCode("K7M 2QX")).toBe("K7M2QX");
    expect(normalizeCode("K0M2QX")).toBeNull(); // 0 is not in the alphabet
    expect(normalizeCode("ABC")).toBeNull();
  });

  it("finds a player's card from a share link code", async () => {
    const code = await codeOf("u2");
    const r = await call("u1", "GET", `/api/friends/code/${code.toLowerCase()}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ clerk_user_id: "u2", username: "Player2", relation: "none" });
    expect((await call("u2", "GET", `/api/friends/code/${code}`)).body.relation).toBe("self");
    expect((await call("u1", "GET", "/api/friends/code/ZZZZZZ")).status).toBe(404);
  });
});

describe("requests", () => {
  it("sends by code, shows on both sides and pushes to the other player", async () => {
    const r = await call("u1", "POST", "/api/friends/requests", { code: await codeOf("u2") });
    expect(r.body).toMatchObject({ result: "sent", friend: { clerk_user_id: "u2" } });

    const mine = (await call("u1", "GET", "/api/friends")).body;
    const theirs = (await call("u2", "GET", "/api/friends")).body;
    expect(mine.outgoing.map((x: any) => x.player.clerk_user_id)).toEqual(["u2"]);
    expect(theirs.incoming.map((x: any) => x.player.username)).toEqual(["Player1"]);
    expect((await call("u2", "GET", "/api/friends/requests/count")).body.count).toBe(1);
    expect((await call("u1", "GET", "/api/friends/requests/count")).body.count).toBe(0);

    await pushed();
    expect(sentForTest).toHaveLength(1);
    expect(sentForTest[0].to).toEqual(["ExponentPushToken[tok-u2]"]);
    expect(sentForTest[0].message).toMatchObject({ body: "Player1 wants to be your friend", data: { type: "friend_request" } });
  });

  it("sends by exact username, any case", async () => {
    const r = await call("u1", "POST", "/api/friends/requests", { username: "player3" });
    expect(r.body.friend.clerk_user_id).toBe("u3");
  });

  it("refuses yourself, unknown players, bots and repeats", async () => {
    expect((await call("u1", "POST", "/api/friends/requests", { user_id: "u1" })).status).toBe(400);
    expect((await call("u1", "POST", "/api/friends/requests", { code: "ZZZZZZ" })).status).toBe(404);
    expect((await call("u1", "POST", "/api/friends/requests", { user_id: "bot:1" })).status).toBe(404);
    expect((await call("u1", "POST", "/api/friends/requests", {})).status).toBe(400);
    await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    const again = await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    expect(again.status).toBe(409);
  });

  it("accepting makes you friends and tells the sender", async () => {
    await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    const req = (await call("u2", "GET", "/api/friends")).body.incoming[0];
    // The sender can't accept their own request.
    expect((await call("u1", "POST", `/api/friends/requests/${req.id}/accept`)).status).toBe(404);
    expect((await call("u3", "POST", `/api/friends/requests/${req.id}/accept`)).status).toBe(404);

    sentForTest.length = 0;
    const r = await call("u2", "POST", `/api/friends/requests/${req.id}/accept`);
    expect(r.body.friend).toMatchObject({ clerk_user_id: "u1" });
    await pushed();
    expect(sentForTest[0].message).toMatchObject({ body: "Player2 accepted your friend request", data: { type: "friend_accept" } });

    const a = (await call("u1", "GET", "/api/friends")).body;
    const b = (await call("u2", "GET", "/api/friends")).body;
    expect(a.friends.map((f: any) => f.clerk_user_id)).toEqual(["u2"]);
    expect(b.friends.map((f: any) => f.clerk_user_id)).toEqual(["u1"]);
    expect(a.outgoing).toHaveLength(0);
    expect(b.incoming).toHaveLength(0);
    expect((await call("u1", "POST", "/api/friends/requests", { user_id: "u2" })).status).toBe(409);
  });

  it("asking someone who already asked you makes you friends straight away", async () => {
    await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    const r = await call("u2", "POST", "/api/friends/requests", { user_id: "u1" });
    expect(r.body.result).toBe("friends");
    expect((await call("u1", "GET", "/api/friends")).body.friends).toHaveLength(1);
  });

  it("after a decline the sender waits a week before asking again", async () => {
    await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    const req = (await call("u2", "GET", "/api/friends")).body.incoming[0];
    expect((await call("u2", "POST", `/api/friends/requests/${req.id}/decline`)).status).toBe(200);
    expect((await call("u2", "GET", "/api/friends")).body.incoming).toHaveLength(0);
    expect((await call("u1", "GET", "/api/friends")).body.outgoing).toHaveLength(0);

    expect((await call("u1", "POST", "/api/friends/requests", { user_id: "u2" })).status).toBe(429);
    // The one who declined can still change their mind.
    await Friendship.updateMany({}, { $set: { respondedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) } });
    expect((await call("u1", "POST", "/api/friends/requests", { user_id: "u2" })).body.result).toBe("sent");
    expect((await call("u2", "GET", "/api/friends")).body.incoming).toHaveLength(1);
  });

  it("the one who declined can send their own request", async () => {
    await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    const req = (await call("u2", "GET", "/api/friends")).body.incoming[0];
    await call("u2", "POST", `/api/friends/requests/${req.id}/decline`);
    expect((await call("u2", "POST", "/api/friends/requests", { user_id: "u1" })).body.result).toBe("sent");
    expect((await call("u1", "GET", "/api/friends")).body.incoming).toHaveLength(1);
  });

  it("the sender can cancel; only they can", async () => {
    await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    const req = (await call("u1", "GET", "/api/friends")).body.outgoing[0];
    expect((await call("u2", "DELETE", `/api/friends/requests/${req.id}`)).status).toBe(404);
    expect((await call("u1", "DELETE", `/api/friends/requests/${req.id}`)).status).toBe(200);
    expect((await call("u2", "GET", "/api/friends")).body.incoming).toHaveLength(0);
    // and can ask again right away
    expect((await call("u1", "POST", "/api/friends/requests", { user_id: "u2" })).body.result).toBe("sent");
  });

  it("limits requests per day", async () => {
    const now = new Date();
    await Friendship.insertMany(
      Array.from({ length: DAILY_REQUESTS }, (_, i) => ({ a: "u1", b: `x${i}`, requesterId: "u1", status: "declined", createdAt: now })),
    );
    const r = await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    expect(r.status).toBe(429);
  });
});

describe("friends list", () => {
  it("unfriending removes it for both", async () => {
    await befriend("u1", "u2");
    expect((await call("u2", "DELETE", "/api/friends/u1")).status).toBe(200);
    expect((await call("u1", "GET", "/api/friends")).body.friends).toHaveLength(0);
    expect((await call("u2", "GET", "/api/friends")).body.friends).toHaveLength(0);
  });

  it("blocking ends the friendship and stops new requests both ways", async () => {
    await befriend("u1", "u2");
    expect((await call("u1", "POST", "/api/profiles/block", { user_id: "u2" })).status).toBe(200);
    expect((await call("u2", "GET", "/api/friends")).body.friends).toHaveLength(0);
    expect((await call("u2", "POST", "/api/friends/requests", { user_id: "u1" })).status).toBe(400);
    expect((await call("u1", "POST", "/api/friends/requests", { user_id: "u2" })).status).toBe(400);
  });

  it("deleting an account removes its friendships", async () => {
    await befriend("u1", "u2");
    await call("u3", "POST", "/api/friends/requests", { user_id: "u1" });
    expect((await call("u1", "DELETE", "/api/profiles/me")).status).toBe(200);
    expect(await Friendship.countDocuments({})).toBe(0);
    expect((await call("u2", "GET", "/api/friends")).body.friends).toHaveLength(0);
  });

  it("shows what friends are doing: playing first, then at a table, then offline", async () => {
    for (const u of ["u2", "u3", "u4"]) await befriend("u1", u);
    const now = new Date();
    const playing = new mongoose.Types.ObjectId();
    const waiting = new mongoose.Types.ObjectId();
    const stale = new mongoose.Types.ObjectId();
    await Room.collection.insertMany([
      { _id: playing, name: "Friday night", creatorId: "u2", status: "playing", currentRound: 3, totalRounds: 5, createdAt: now },
      { _id: waiting, name: "Lunch break", creatorId: "u3", status: "waiting", currentRound: 0, totalRounds: 3, createdAt: now },
      { _id: stale, name: "Old game", creatorId: "u4", status: "playing", currentRound: 1, totalRounds: 3, createdAt: now },
    ]);
    await RoomPlayer.collection.insertMany([
      { roomId: playing, clerkUserId: "u2", username: "Player2", status: "online" },
      { roomId: waiting, clerkUserId: "u3", username: "Player3", status: "online" },
      { roomId: stale, clerkUserId: "u4", username: "Player4", status: "online" },
    ]);
    await GameState.collection.insertMany([
      { roomId: playing, phase: "playing", updatedAt: now },
      { roomId: stale, phase: "playing", updatedAt: new Date(Date.now() - 2 * 60 * 60_000) },
    ]);

    const list = (await call("u1", "GET", "/api/friends")).body.friends;
    expect(list.map((f: any) => [f.clerk_user_id, f.status])).toEqual([
      ["u2", "playing"],
      ["u3", "table"],
      ["u4", "offline"],
    ]);
    expect(list[0].activity).toMatchObject({ kind: "playing", room_name: "Friday night", round: 3, total_rounds: 5 });
    expect(list[1].activity).toMatchObject({ kind: "table", room_id: String(waiting) });
  });
});

describe("search and relations", () => {
  it("finds by name start or code, says how you're related, and hides blockers", async () => {
    await call("u1", "POST", "/api/friends/requests", { user_id: "u2" });
    const byName = (await call("u1", "GET", "/api/friends/search?q=play")).body;
    expect(byName.map((p: any) => [p.clerk_user_id, p.relation])).toEqual(
      expect.arrayContaining([
        ["u2", "outgoing"],
        ["u3", "none"],
        ["u4", "none"],
      ]),
    );
    expect(byName.find((p: any) => p.clerk_user_id === "u1")).toBeUndefined();

    const byCode = (await call("u1", "GET", `/api/friends/search?q=${await codeOf("u4")}`)).body;
    expect(byCode.map((p: any) => p.clerk_user_id)).toEqual(["u4"]);

    await call("u3", "POST", "/api/profiles/block", { user_id: "u1" });
    const after = (await call("u1", "GET", "/api/friends/search?q=player")).body;
    expect(after.find((p: any) => p.clerk_user_id === "u3")).toBeUndefined();
    expect((await call("u1", "GET", "/api/friends/search?q=p")).body).toEqual([]);
  });

  it("reports relations for a list of players", async () => {
    await befriend("u1", "u2");
    await call("u3", "POST", "/api/friends/requests", { user_id: "u1" });
    const r = (await call("u1", "POST", "/api/friends/relations", { user_ids: ["u2", "u3", "u4"] })).body;
    expect(r).toEqual({ u2: "friends", u3: "incoming", u4: "none" });
  });
});
