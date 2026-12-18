import { describe, expect, it } from "vitest";
import { chooseBid, choosePlay } from "../src/lib/autopilot.js";
import { deadlineFor, isBot, turnWindowMs, TURN_MS, SCORING_MS } from "../src/lib/deadlines.js";
import { withRoomLock } from "../src/lib/roomLock.js";

const t = (card: number) => ({ clerk_user_id: "x", username: "x", seat_order: 1, card });

describe("autopilot bid", () => {
  it("bids a multiple of 5 and never negative", () => {
    const bid = chooseBid([5, 40, 120, 245, 250], 5, 10);
    expect(bid % 5).toBe(0);
    expect(bid).toBeGreaterThanOrEqual(0);
  });

  it("bids more for a strong hand than a weak one", () => {
    const strong = chooseBid([210, 220, 230, 240, 250], 5, 5);
    const weak = chooseBid([5, 10, 15, 20, 25], 5, 5);
    expect(strong).toBeGreaterThan(weak);
    expect(weak).toBe(0);
  });

  it("returns 0 for an empty hand", () => {
    expect(chooseBid([], 4, 10)).toBe(0);
  });
});

describe("autopilot play", () => {
  it("wins as cheaply as possible when it still needs points", () => {
    expect(choosePlay([10, 35, 60, 90], [t(30), t(50)], 40)).toBe(60);
  });
  it("throws the lowest card when it cannot win", () => {
    expect(choosePlay([10, 20], [t(90)], 40)).toBe(10);
  });
  it("throws the lowest card once the bid is made", () => {
    expect(choosePlay([10, 95], [t(30)], 0)).toBe(10);
  });
  it("leads with the highest card when it needs points", () => {
    expect(choosePlay([10, 95, 40], [], 30)).toBe(95);
  });
});

describe("deadlines", () => {
  it("gives each kind of player the right window", () => {
    expect(turnWindowMs("playing", "online")).toBe(TURN_MS.online);
    expect(turnWindowMs("bidding", "away")).toBe(TURN_MS.away);
    expect(turnWindowMs("dealing", "autopilot")).toBe(TURN_MS.bot);
    expect(turnWindowMs("playing", "left")).toBe(TURN_MS.bot);
    expect(turnWindowMs("scoring", "online")).toBe(SCORING_MS);
    expect(turnWindowMs("finished", "online")).toBeNull();
    expect(deadlineFor("finished", "online")).toBeNull();
    expect(deadlineFor("playing", "away", 1000)?.getTime()).toBe(1000 + TURN_MS.away);
    expect(isBot("left")).toBe(true);
    expect(isBot("away")).toBe(false);
  });
});

describe("room lock", () => {
  it("runs actions for one room strictly one after another", async () => {
    const log: string[] = [];
    const slow = (name: string, ms: number) =>
      withRoomLock("r1", async () => {
        log.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`${name}:end`);
      });
    await Promise.all([slow("a", 30), slow("b", 5), slow("c", 1)]);
    expect(log).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  });

  it("keeps going after a failed action", async () => {
    const bad = withRoomLock("r2", async () => {
      throw new Error("boom");
    });
    await expect(bad).rejects.toThrow("boom");
    await expect(withRoomLock("r2", async () => 42)).resolves.toBe(42);
  });
});
