// Socket identity: a signed-in socket can only act as its own user, old apps
// without a token still work unless turned off, and too-old apps are told to update.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import { io as connect, type Socket } from "socket.io-client";

// Tokens in these tests are "tok:<userId>"; anything else is invalid.
vi.mock("../src/lib/verifyToken.js", () => ({
  userIdFromToken: async (t: string) => (t.startsWith("tok:") ? t.slice(4) : null),
}));

const { initSocket, emitToUser, isOnScreen } = await import("../src/socket/index.js");
const { config } = await import("../src/config.js");

let server: http.Server;
let url: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  server = http.createServer();
  initSocket(server);
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  sockets.splice(0).forEach((s) => s.disconnect());
  config.requireSocketAuth = false;
  config.minProtocol = 0;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Connects; resolves with the socket, or with the connect error's message. */
function open(auth?: Record<string, unknown>): Promise<Socket | string> {
  return new Promise((resolve) => {
    const s = connect(url, { transports: ["websocket"], forceNew: true, reconnection: false, auth });
    sockets.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", (e) => resolve(e.message));
  });
}

describe("socket identity", () => {
  it("only lets a signed-in socket into its own invite channel", async () => {
    const s = (await open({ token: "tok:alice", v: 1 })) as Socket;
    const got: string[] = [];
    s.on("invite", (p: { to: string }) => got.push(p.to));
    s.emit("join:user", { userId: "bob" });
    s.emit("join:user", { userId: "alice" });
    await wait(150);
    emitToUser("bob", "invite", { to: "bob" });
    emitToUser("alice", "invite", { to: "alice" });
    await wait(150);
    expect(got).toEqual(["alice"]);
  });

  it("won't let a signed-in socket take someone else's seat", async () => {
    const s = (await open({ token: "tok:alice", v: 1 })) as Socket;
    s.emit("join:room", { roomId: "r1", userId: "bob" });
    await wait(150);
    expect(await isOnScreen("r1", "bob")).toBe(false);
    s.emit("join:room", { roomId: "r1", userId: "alice" });
    await wait(150);
    expect(await isOnScreen("r1", "alice")).toBe(true);
  });

  it("still serves old apps without a token, until that is turned off", async () => {
    const old = (await open()) as Socket;
    old.emit("join:room", { roomId: "r2", userId: "carol" });
    await wait(150);
    expect(await isOnScreen("r2", "carol")).toBe(true);

    config.requireSocketAuth = true;
    expect(await open()).toBe("unauthorized");
    expect(await open({ token: "forged" })).toBe("unauthorized");
    expect(typeof (await open({ token: "tok:dave", v: 1 }))).toBe("object");
  });

  it("tells apps older than the minimum protocol to update", async () => {
    config.minProtocol = 2;
    expect(await open({ token: "tok:erin", v: 1 })).toBe("update_required");
    expect(await open({ token: "tok:erin" })).toBe("update_required");
    expect(typeof (await open({ token: "tok:erin", v: 2 }))).toBe("object");
  });
});
