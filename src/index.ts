import http from "http";
import app from "./app.js";
import { config } from "./config.js";
import { connectDb } from "./db.js";
import { initSocket } from "./socket/index.js";

async function main() {
  await connectDb();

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
