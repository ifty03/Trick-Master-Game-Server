import type { Server as HttpServer } from "http";
import { Server } from "socket.io";
import { config } from "../config.js";
import { GameState } from "../models/GameState.js";
import { mapGameState, viewFor } from "../lib/serialize.js";
import { setPlayerAway, setPlayerOnline } from "../services/gameService.js";
import { canSwearRevenge, roastHit, roastNickname } from "../services/roastService.js";
import { HITS_PER_SECOND, RateLimiter } from "../lib/roast.js";
import { EMOTE_BURST, EMOTES_PER_SECOND, isEmoteId } from "../lib/emotes.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { setPresenceCheck } from "../services/turnNotify.js";
import { userIdFromToken } from "../lib/verifyToken.js";
import { setOnlineLookup, type Online } from "../services/friendService.js";
import { Profile } from "../models/Profile.js";
import { Room } from "../models/Room.js";
import { addWatcher, checkWatch, removeWatcher, spectatorCount, WatchError } from "../services/watchService.js";

/** Spectator reactions: a few a minute at most per phone. */
const REACTIONS_PER_SECOND = 0.4;
const REACTION_BURST = 3;

type Ack = (res: { ok: boolean; reason?: string; code?: string; spectators?: number }) => void;
const ackOf = (fn: unknown): Ack => (typeof fn === "function" ? (fn as Ack) : () => {});

let io: Server | null = null;

export function initSocket(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    cors: {
      origin: config.corsOrigin === "*" ? true : config.corsOrigin,
      methods: ["GET", "POST"],
    },
  });
  // "Your turn" pushes go only to players whose app isn't on screen.
  setPresenceCheck(isOnScreen);
  // Friends lists show who has the app open right now.
  setOnlineLookup(onlineUsers);

  // Who is this socket? The app sends its sign-in token and protocol version
  // when it connects. Old apps send neither: they still connect unless
  // REQUIRE_SOCKET_AUTH or MIN_PROTOCOL say otherwise.
  io.use(async (socket, next) => {
    const auth = (socket.handshake.auth ?? {}) as { token?: unknown; v?: unknown };
    const protocol = typeof auth.v === "number" ? auth.v : 0;
    if (protocol < config.minProtocol) return next(new Error("update_required"));
    socket.data.protocol = protocol;
    if (typeof auth.token === "string" && auth.token) {
      socket.data.authUserId = (await userIdFromToken(auth.token)) ?? undefined;
    }
    if (config.requireSocketAuth && !socket.data.authUserId) return next(new Error("unauthorized"));
    next();
  });

  io.on("connection", (socket) => {
    /**
     * The user this socket may act as. A verified socket is only ever its own
     * user, whatever id the app sends; an old app without a token is trusted
     * unless REQUIRE_SOCKET_AUTH is on.
     */
    const actingAs = (claimed: unknown): string | undefined => {
      const verified = socket.data.authUserId as string | undefined;
      if (verified) return claimed === undefined || claimed === verified ? verified : undefined;
      if (config.requireSocketAuth) return undefined;
      return typeof claimed === "string" && claimed.length > 0 && claimed.length < 200 ? claimed : undefined;
    };

    socket.on("join:lobby", () => {
      socket.join("lobby");
    });

    // The app reports when it goes to the background, for "your turn" pushes.
    socket.on("presence", (payload: { background?: unknown } | null) => {
      socket.data.background = payload?.background === true;
    });

    // A personal channel for invites.
    socket.on("join:user", (payload: { userId?: unknown } | null) => {
      const userId = actingAs(payload?.userId);
      if (!userId) return;
      socket.join(`user:${userId}`);
      socket.data.userChannel = userId;
      touchLastSeen(userId);
    });

    socket.on("join:room", async (payload: string | { roomId?: string; userId?: string }) => {
      const roomId = typeof payload === "string" ? payload : payload?.roomId;
      // Watching a room needs no identity; taking a seat back needs the right one.
      const claimed = typeof payload === "string" ? undefined : payload?.userId;
      // A signed-in app is always its own user, even if it didn't say (yet).
      const userId = claimed === undefined ? (socket.data.authUserId as string | undefined) : actingAs(claimed);
      if (!roomId || typeof roomId !== "string") return;

      // A game being played is shown only to its players (spectators come in
      // through watch:room, which checks who may watch).
      try {
        const room = await Room.findById(roomId).select("status").lean().catch(() => null);
        if (room?.status === "playing" && !(userId && (await RoomPlayer.exists({ roomId, clerkUserId: userId })))) {
          socket.emit("watch:required", { room_id: roomId });
          return;
        }
      } catch {
        // fall through: an unreadable room just has nothing to show
      }

      stopWatching();
      socket.data.roomId = roomId;
      if (userId) socket.data.userId = userId;
      socket.join(`room:${roomId}`);

      try {
        // Reconnect / rejoin: give the player their seat back from the autopilot.
        if (userId) await setPlayerOnline(roomId, userId);
        const gs = await GameState.findOne({ roomId });
        if (gs) socket.emit("game:state", viewFor(mapGameState(gs), socket.data.userId));
        // Who is watching, for the eye on the table.
        if (spectatorCount(roomId)) socket.emit("spectators", { room_id: roomId, count: spectatorCount(roomId) });
      } catch {
        // non-critical — client will fetch state via REST if needed
      }
    });

    // ── Spectators ───────────────────────────────────────────────────────
    // A spectator is in the room's channel without a seat: socket.data.userId
    // stays unset, so they get no hand and can't play, emote or roast.
    const stopWatching = () => {
      const roomId = socket.data.watching as string | undefined;
      const watcher = socket.data.watcherId as string | undefined;
      if (!roomId || !watcher) return;
      socket.data.watching = undefined;
      socket.data.watcherId = undefined;
      socket.leave(`room:${roomId}`);
      if (socket.data.roomId === roomId) socket.data.roomId = undefined;
      removeWatcher(roomId, watcher);
      emitSpectators(roomId);
    };

    const watchLimit = new RateLimiter(1, 5);
    socket.on("watch:room", async (payload: { roomId?: unknown; userId?: unknown; code?: unknown } | null, fn?: unknown) => {
      const ack = ackOf(fn);
      if (!watchLimit.take()) return ack({ ok: false, reason: "Too fast" });
      const roomId = typeof payload?.roomId === "string" ? payload.roomId : "";
      // Watching needs a signed-in user (for the rules and the spectator limit).
      const userId = socket.data.authUserId ? actingAs(payload?.userId) : undefined;
      if (!userId) return ack({ ok: false, code: "private", reason: "Sign in to watch games." });
      try {
        await checkWatch(roomId, userId, payload?.code);
        if (socket.data.watching !== roomId) {
          stopWatching();
          if (socket.data.roomId) socket.leave(`room:${socket.data.roomId}`);
          socket.data.userId = undefined;
          socket.data.roomId = roomId;
          socket.data.watching = roomId;
          socket.data.watcherId = userId;
          const name = await Profile.findOne({ clerkUserId: userId }).select("username").lean();
          socket.data.watcherName = (name as { username?: string } | null)?.username ?? "Someone";
          socket.join(`room:${roomId}`);
          addWatcher(roomId, userId);
          emitSpectators(roomId);
        }
        const gs = await GameState.findOne({ roomId });
        if (gs) socket.emit("game:state", viewFor(mapGameState(gs), undefined));
        ack({ ok: true, spectators: spectatorCount(roomId) });
      } catch (err) {
        if (err instanceof WatchError) return ack({ ok: false, code: err.code, reason: err.message });
        console.error("[Socket] watch:room error:", err);
        ack({ ok: false, reason: "Server error" });
      }
    });

    socket.on("watch:leave", () => stopWatching());

    // Spectators cheer: an emote that floats up on everyone's screen.
    const reactLimit = new RateLimiter(REACTIONS_PER_SECOND, REACTION_BURST);
    socket.on("watch:react", (payload: unknown, fn?: unknown) => {
      const ack = ackOf(fn);
      const roomId = socket.data.watching as string | undefined;
      if (!roomId) return ack({ ok: false, reason: "Not watching" });
      const emote = (payload as { emote?: unknown } | null)?.emote;
      if (!isEmoteId(emote)) return ack({ ok: false, reason: "Unknown emote" });
      if (!reactLimit.take()) return ack({ ok: false, reason: "Too fast" });
      socket.to(`room:${roomId}`).emit("watch:react", { emote, name: socket.data.watcherName ?? "Someone" });
      ack({ ok: true });
    });

    socket.on("leave:room", (roomId: string) => {
      if (roomId && socket.data.watching === roomId) return stopWatching();
      if (roomId) socket.leave(`room:${roomId}`);
      // Intentional leave — don't treat the upcoming disconnect as a drop.
      socket.data.roomId = undefined;
      socket.data.userId = undefined;
    });

    // ── Roast moments ────────────────────────────────────────────────────
    // Everything is checked on the server: roast mode on, both players at the
    // table, and the target missed their bid (or came last). Each socket has
    // its own rate limits, so one phone cannot flood the table.
    const hitLimit = new RateLimiter(HITS_PER_SECOND);
    const nickLimit = new RateLimiter(0.5, 2);
    const revengeLimit = new RateLimiter(0.2, 1);
    const emoteLimit = new RateLimiter(EMOTES_PER_SECOND, EMOTE_BURST);
    const who = () => ({ roomId: socket.data?.roomId as string | undefined, userId: socket.data?.userId as string | undefined });

    socket.on("roast:hit", async (payload: { targetId?: string; type?: string }, fn?: unknown) => {
      const ack = ackOf(fn);
      const { roomId, userId } = who();
      if (!roomId || !userId || !payload?.targetId) return ack({ ok: false, reason: "Not at a table" });
      if (!hitLimit.take()) return ack({ ok: false, reason: "Too fast" });
      try {
        const res = await roastHit(roomId, userId, payload.targetId, payload.type);
        if (!res.ok) return ack(res);
        // The sender already played it locally; everyone else sees it now.
        socket.to(`room:${roomId}`).emit("roast:hit", { from_id: userId, target_id: payload.targetId, type: payload.type });
        ack({ ok: true });
      } catch (err) {
        console.error("[Socket] roast:hit error:", err);
        ack({ ok: false, reason: "Server error" });
      }
    });

    socket.on("roast:nickname", async (payload: { targetId?: string; nickname?: string }, fn?: unknown) => {
      const ack = ackOf(fn);
      const { roomId, userId } = who();
      if (!roomId || !userId || !payload?.targetId) return ack({ ok: false, reason: "Not at a table" });
      if (!nickLimit.take()) return ack({ ok: false, reason: "Too fast" });
      try {
        const res = await roastNickname(roomId, userId, payload.targetId, payload.nickname);
        if (!res.ok) return ack(res);
        io?.to(`room:${roomId}`).emit("roast:nickname", { from_id: userId, target_id: payload.targetId, nickname: payload.nickname });
        ack({ ok: true });
      } catch (err) {
        console.error("[Socket] roast:nickname error:", err);
        ack({ ok: false, reason: "Server error" });
      }
    });

    socket.on("roast:revenge", async (_payload: unknown, fn?: unknown) => {
      const ack = ackOf(fn);
      const { roomId, userId } = who();
      if (!roomId || !userId) return ack({ ok: false, reason: "Not at a table" });
      if (!revengeLimit.take()) return ack({ ok: false, reason: "Too fast" });
      try {
        if (!(await canSwearRevenge(roomId, userId))) return ack({ ok: false, reason: "Nothing to avenge" });
        io?.to(`room:${roomId}`).emit("roast:revenge", { from_id: userId });
        ack({ ok: true });
      } catch (err) {
        console.error("[Socket] roast:revenge error:", err);
        ack({ ok: false, reason: "Server error" });
      }
    });

    // Quick emote: shown over the sender's seat on everyone else's phone.
    socket.on("emote", async (payload: unknown, fn?: unknown) => {
      const ack = ackOf(fn);
      const { roomId, userId } = who();
      if (!roomId || !userId) return ack({ ok: false, reason: "Not at a table" });
      const emote = (payload as { emote?: unknown } | null)?.emote;
      if (!isEmoteId(emote)) return ack({ ok: false, reason: "Unknown emote" });
      if (!emoteLimit.take()) return ack({ ok: false, reason: "Too fast" });
      try {
        if (!(await RoomPlayer.exists({ roomId, clerkUserId: userId }))) return ack({ ok: false, reason: "Not at this table" });
        socket.to(`room:${roomId}`).emit("emote", { from_id: userId, emote });
        ack({ ok: true });
      } catch (err) {
        console.error("[Socket] emote error:", err);
        ack({ ok: false, reason: "Server error" });
      }
    });

    // Connection lost: mark the player away. They get a short grace period on
    // their turn, then the autopilot plays for them until they reconnect.
    socket.on("disconnect", async () => {
      stopWatching();
      // Last app window closed: remember when, for "Seen 2 h ago".
      const channelUser = socket.data?.userChannel as string | undefined;
      if (channelUser && !io?.sockets.adapter.rooms.get(`user:${channelUser}`)?.size) touchLastSeen(channelUser);
      const roomId = socket.data?.roomId as string | undefined;
      const userId = socket.data?.userId as string | undefined;
      if (!roomId || !userId || !io) return;
      try {
        // Same user still has another live socket in the room → not actually gone.
        const sockets = await io.in(`room:${roomId}`).fetchSockets();
        if (sockets.some((s) => s.data?.userId === userId)) return;
        await setPlayerAway(roomId, userId);
      } catch (err) {
        console.error("[Socket] disconnect handler error:", err);
      }
    });
  });

  return io;
}

/** Who of these players has the app open: "online" on screen, "away" in the background. */
export function onlineUsers(ids: string[]): Map<string, Online> {
  const out = new Map<string, Online>();
  if (!io) return out;
  for (const id of ids) {
    const sids = io.sockets.adapter.rooms.get(`user:${id}`);
    if (!sids?.size) continue;
    const onScreen = [...sids].some((sid) => io!.sockets.sockets.get(sid)?.data?.background !== true);
    out.set(id, onScreen ? "online" : "away");
  }
  return out;
}

function touchLastSeen(userId: string) {
  Profile.updateOne({ clerkUserId: userId }, { $set: { lastSeenAt: new Date() } }).catch(() => {});
}

export function getIO(): Server {
  if (!io) throw new Error("Socket.io not initialized");
  return io;
}

// Emitters are no-ops until the socket server exists (e.g. in tests).
export function emitLobbyUpdate() {
  io?.to("lobby").emit("lobby:updated");
}

export function emitRoomUpdate(roomId: string, payload: Record<string, unknown>) {
  // room_id lets an app that follows two tables tell the updates apart.
  io?.to(`room:${roomId}`).emit("room:updated", { room_id: roomId, ...payload });
}

export function emitRoomPlayers(roomId: string, players: unknown) {
  io?.to(`room:${roomId}`).emit("room:players", players);
}

/** Is this player looking at the app at this table right now? */
export async function isOnScreen(roomId: string, userId: string) {
  if (!io) return true;
  const sockets = await io.in(`room:${roomId}`).fetchSockets();
  return sockets.some((s) => s.data?.userId === userId && !s.data?.background);
}

/** Tell the table how many people are watching. */
export function emitSpectators(roomId: string) {
  io?.to(`room:${roomId}`).emit("spectators", { room_id: roomId, count: spectatorCount(roomId) });
}

/** Send every spectator of a game away (the host turned watching off). */
export async function endWatching(roomId: string, reason: "host" | "ended") {
  if (!io) return;
  const sockets = await io.in(`room:${roomId}`).fetchSockets();
  for (const s of sockets) {
    if (s.data?.watching !== roomId) continue;
    s.emit("watch:ended", { room_id: roomId, reason });
    s.leave(`room:${roomId}`);
    const watcher = s.data.watcherId as string | undefined;
    s.data.watching = undefined;
    s.data.watcherId = undefined;
    s.data.roomId = undefined;
    if (watcher) removeWatcher(roomId, watcher);
  }
  emitSpectators(roomId);
}

export function emitToUser(userId: string, event: string, payload: unknown) {
  io?.to(`user:${userId}`).emit(event, payload);
}

export function emitToRoom(roomId: string, event: string, payload: unknown) {
  io?.to(`room:${roomId}`).emit(event, payload);
}

/** Send each phone at the table its own view of the game (its own hand only). */
export function emitGameState(roomId: string, gameState: { hands?: Record<string, number[]> }) {
  if (!io) return;
  // fetchSockets on one server resolves in call order, so updates keep their order.
  void io
    .in(`room:${roomId}`)
    .fetchSockets()
    .then((sockets) => {
      for (const s of sockets) s.emit("game:state", viewFor(gameState, s.data?.userId as string | undefined));
    })
    .catch((err) => console.error("[Socket] emitGameState error:", err));
}
