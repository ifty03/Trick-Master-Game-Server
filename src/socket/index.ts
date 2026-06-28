import type { Server as HttpServer } from "http";
import { Server } from "socket.io";
import { config } from "../config.js";
import { GameState } from "../models/GameState.js";
import { Room } from "../models/Room.js";
import { RoomPlayer } from "../models/RoomPlayer.js";
import { mapGameState } from "../lib/serialize.js";
import { schedulePlayerRemoval, cancelPlayerRemoval } from "../lib/disconnectTimeouts.js";
import { removePlayerFromActiveGame } from "../services/gameService.js";

let io: Server | null = null;

// How long a player who fully closes the app has to rejoin before being removed.
const REJOIN_WINDOW_MS = 2 * 60 * 1000;

export function initSocket(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    cors: {
      origin: config.corsOrigin === "*" ? true : config.corsOrigin,
      methods: ["GET", "POST"],
    },
  });

  io.on("connection", (socket) => {
    socket.on("join:lobby", () => {
      socket.join("lobby");
    });

    socket.on("join:room", async (payload: string | { roomId?: string; userId?: string }) => {
      const roomId = typeof payload === "string" ? payload : payload?.roomId;
      const userId = typeof payload === "string" ? undefined : payload?.userId;
      if (!roomId) return;

      socket.data.roomId = roomId;
      if (userId) socket.data.userId = userId;
      socket.join(`room:${roomId}`);

      try {
        // Reconnect / rejoin: this player is back, so cancel any pending removal
        // (e.g. they briefly backgrounded the app) and clear the disconnect flag.
        if (userId) {
          cancelPlayerRemoval(roomId, userId);
          const player = await RoomPlayer.findOne({ roomId, clerkUserId: userId });
          if (player?.disconnectedAt) {
            player.disconnectedAt = null;
            await player.save();
          }
        }
        const gs = await GameState.findOne({ roomId });
        if (gs) socket.emit("game:state", mapGameState(gs));
      } catch {
        // non-critical — client will fetch state via REST if needed
      }
    });

    socket.on("leave:room", (roomId: string) => {
      if (roomId) socket.leave(`room:${roomId}`);
      // Intentional leave — don't treat the upcoming disconnect as a quit
      socket.data.roomId = undefined;
      socket.data.userId = undefined;
    });

    // App fully closed → socket drops and won't reconnect. Give the player a
    // 2-minute window to rejoin before removing them. A backgrounded app keeps
    // (or quickly re-establishes) its socket, so this won't fire for it.
    socket.on("disconnect", async () => {
      const roomId = socket.data?.roomId as string | undefined;
      const userId = socket.data?.userId as string | undefined;
      if (!roomId || !userId || !io) return;

      try {
        // If the same user still has another live socket in the room (quick
        // reconnect / second device), they're not actually gone.
        const sockets = await io.in(`room:${roomId}`).fetchSockets();
        if (sockets.some((s) => s.data?.userId === userId)) return;

        const room = await Room.findById(roomId);
        if (!room || room.status !== "playing") return;
        const player = await RoomPlayer.findOne({ roomId, clerkUserId: userId });
        if (!player) return;

        player.disconnectedAt = new Date();
        await player.save();

        schedulePlayerRemoval(
          roomId,
          userId,
          async () => {
            const rp = await RoomPlayer.findOne({ roomId, clerkUserId: userId });
            if (rp?.disconnectedAt) await removePlayerFromActiveGame(roomId, userId);
          },
          REJOIN_WINDOW_MS
        );
      } catch (err) {
        console.error("[Socket] disconnect handler error:", err);
      }
    });
  });

  return io;
}

export function getIO(): Server {
  if (!io) throw new Error("Socket.io not initialized");
  return io;
}

export function emitLobbyUpdate() {
  getIO().to("lobby").emit("lobby:updated");
}

export function emitRoomUpdate(roomId: string, payload: unknown) {
  getIO().to(`room:${roomId}`).emit("room:updated", payload);
}

export function emitRoomPlayers(roomId: string, players: unknown) {
  getIO().to(`room:${roomId}`).emit("room:players", players);
}

export function emitGameState(roomId: string, gameState: unknown) {
  getIO().to(`room:${roomId}`).emit("game:state", gameState);
}
