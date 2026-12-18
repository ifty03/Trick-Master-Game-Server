// Room data sent to apps must never include the password hash: anyone could
// copy it and try to crack a private table's password offline.

import { describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { Types } from "mongoose";
import { mapRoom, PRIVATE_PLACEHOLDER } from "../src/lib/serialize.js";

const base = {
  _id: new Types.ObjectId(),
  name: "Friday night",
  creatorId: "u1",
  status: "waiting",
  cardsPerPlayer: 10,
  totalRounds: 3,
  currentRound: 0,
  shortId: "ABC123",
};

describe("mapRoom", () => {
  it("marks a private room without sending its password hash", async () => {
    const hash = await bcrypt.hash("secret-pass", 4);
    const out = mapRoom({ ...base, password: hash });
    const json = JSON.stringify(out);
    expect(json).not.toContain(hash);
    expect(json).not.toMatch(/\$2[aby]\$/); // no bcrypt hash of any kind
    expect(json).not.toContain("secret-pass");
    expect(out.is_private).toBe(true);
    // older app versions only check that `password` is set
    expect(out.password).toBe(PRIVATE_PLACEHOLDER);
  });

  it("marks an open room as not private", () => {
    const out = mapRoom({ ...base, password: null });
    expect(out.is_private).toBe(false);
    expect(out.password).toBeNull();
  });
});
