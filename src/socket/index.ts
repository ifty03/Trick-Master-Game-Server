import type { Server as HttpServer } from "http";
import { Server } from "socket.io";
import { config } from "../config.js";

let io: Server | null = null;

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

    socket.on("join:room", (roomId: string) => {
      if (roomId) socket.join(`room:${roomId}`);
    });

    socket.on("leave:room", (roomId: string) => {
      if (roomId) socket.leave(`room:${roomId}`);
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
