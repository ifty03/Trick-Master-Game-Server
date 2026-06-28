import http from "http";
import app from "./app.js";
import { config } from "./config.js";
import { connectDb } from "./db.js";
import { initSocket } from "./socket/index.js";
import { RoomPlayer } from "./models/RoomPlayer.js";
import { GameState } from "./models/GameState.js";
import { removePlayerFromActiveGame } from "./services/gameService.js";
import { schedulePlayerRemoval } from "./lib/disconnectTimeouts.js";

async function main() {
  await connectDb();

  // On restart, reconnect in-flight disconnect timers.
  // If the rejoin deadline already passed → remove immediately.
  // If it hasn't → reschedule the remaining time so the window is honoured.
  try {
    const orphans = await RoomPlayer.find({ disconnectedAt: { $ne: null } });
    let removed = 0;
    let rescheduled = 0;
    for (const p of orphans) {
      const roomId = String(p.roomId);
      const gs = await GameState.findOne({ roomId });
      const deadline = gs?.waitingForPlayer?.clerkUserId === p.clerkUserId
        ? gs.waitingForPlayer!.rejoinDeadline
        : null;

      const now = new Date();
      if (!deadline || deadline <= now) {
        // Deadline passed (or never set) — remove now
        await removePlayerFromActiveGame(roomId, p.clerkUserId);
        removed++;
      } else {
        // Deadline still in the future — reschedule the remaining time
        const remaining = deadline.getTime() - now.getTime();
        schedulePlayerRemoval(roomId, p.clerkUserId, async () => {
          const rp = await RoomPlayer.findOne({ roomId, clerkUserId: p.clerkUserId });
          if (rp?.disconnectedAt) await removePlayerFromActiveGame(roomId, p.clerkUserId);
        }, remaining);
        rescheduled++;
      }
    }
    if (removed > 0) console.log(`[Startup] Removed ${removed} expired disconnected player(s).`);
    if (rescheduled > 0) console.log(`[Startup] Rescheduled timer for ${rescheduled} player(s) still within rejoin window.`);
  } catch (err) {
    console.error("[Startup] Error during disconnect reconciliation:", err);
  }

  const server = http.createServer(app);
  initSocket(server);

  server.listen(config.port, "0.0.0.0", () => {
    console.log(`CardGame server listening on http://0.0.0.0:${config.port}`);
  });
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
