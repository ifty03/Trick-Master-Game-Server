import http from "http";
import { backfill } from "./services/ratingService.js";
import app from "./app.js";
import { config } from "./config.js";
import { connectDb } from "./db.js";
import { initSocket } from "./socket/index.js";
import { markEveryoneAwayAfterRestart } from "./services/gameService.js";
import { startSweeper } from "./lib/sweeper.js";

// Never let one failed promise take the whole game server down.
process.on("unhandledRejection", (reason) => {
  console.error("[Process] Unhandled promise rejection:", reason);
});

async function main() {
  await connectDb();

  // Sockets don't survive a restart. Treat everyone in a running game as away
  // until their app reconnects; turn deadlines are stored in the database and
  // the sweeper picks them up, so no game is left waiting.
  try {
    const n = await markEveryoneAwayAfterRestart();
    if (n > 0) console.log(`[Startup] Marked ${n} player(s) away until they reconnect.`);
  } catch (err) {
    console.error("[Startup] Error marking players away:", err);
  }

  // Crown Rating: rate past games once (later runs find nothing new and stop quickly).
  backfill()
    .then((n) => n && console.log(`[Startup] Rated ${n} past game(s).`))
    .catch((err) => console.error("[Startup] Rating back-fill failed:", err));

  const server = http.createServer(app);
  initSocket(server);
  startSweeper();

  server.listen(config.port, "0.0.0.0", () => {
    console.log(`CardGame server listening on http://0.0.0.0:${config.port}`);
  });
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
