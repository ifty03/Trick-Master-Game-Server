// "Your turn" pushes: only to players whose app is in the background, once per
// turn, never to bots, and a "you've been challenged" push for duels.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Profile } from "../src/models/Profile.js";
import { sentForTest } from "../src/services/pushService.js";
import { notifyTurn, setPresenceCheck, forgetRoom } from "../src/services/turnNotify.js";

let mongo: MongoMemoryServer;
const onScreen = new Set<string>();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  setPresenceCheck(async (_room, uid) => onScreen.has(uid));
}, 120_000);

afterAll(async () => {
  setPresenceCheck(async () => true);
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  sentForTest.length = 0;
  onScreen.clear();
  forgetRoom("r1");
  await Profile.deleteMany({});
  await Profile.create({ clerkUserId: "u1", username: "P1", pushTokens: ["ExponentPushToken[one]"] });
  await Profile.create({ clerkUserId: "u2", username: "P2", pushTokens: ["ExponentPushToken[two]"] });
});

const turn = (actorId: string, turnKey: string, phase = "playing") =>
  notifyTurn({ roomId: "r1", roomName: "Friday night", phase, round: 1, actorId, turnKey });

describe("your-turn pushes", () => {
  it("pushes once per turn to a player whose app is in the background", async () => {
    await turn("u1", "1:playing:2:0:0");
    await turn("u1", "1:playing:2:0:0"); // same turn, saved again
    expect(sentForTest).toHaveLength(1);
    expect(sentForTest[0]).toMatchObject({ to: ["ExponentPushToken[one]"], message: { title: "Your turn 🃏", body: "Your card at Friday night" } });
    await turn("u1", "1:playing:2:1:0"); // next turn
    expect(sentForTest).toHaveLength(2);
  });

  it("stays quiet when the app is on screen, for bots, and between turns", async () => {
    onScreen.add("u2");
    await turn("u2", "k1", "bidding");
    await turn("bot:r1:1", "k2");
    await turn("u1", "k3", "scoring");
    expect(sentForTest).toHaveLength(0);
  });

  it("tells a challenged player in the background to answer", async () => {
    await notifyTurn({
      roomId: "r1",
      roomName: "Friday night",
      phase: "challenge",
      round: 1,
      turnKey: "1:challenge",
      challengedIds: [{ targetId: "u2", challengerName: "P1" }],
    });
    expect(sentForTest).toHaveLength(1);
    expect(sentForTest[0].message.title).toBe("You've been challenged! ⚔️");
    expect(sentForTest[0].to).toEqual(["ExponentPushToken[two]"]);
  });
});
