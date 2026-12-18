import express from "express";
import cors from "cors";
import router from "./routes/index.js";
import { config } from "./config.js";
import { rateLimit } from "./lib/rateLimit.js";

const app = express();

app.use(
  cors({
    origin: config.corsOrigin === "*" ? true : config.corsOrigin,
  })
);
// Render and similar hosts sit behind a proxy: use the caller's real address.
app.set("trust proxy", 1);
app.use(express.json({ limit: "100kb" }));
// Very generous per address (mobile carriers share one address between many
// phones); the strict limits are per player, on the routes that need them.
app.use("/api", rateLimit("api", 3000, 60_000));

app.get("/", (req, res) => {
  res.send("CardGame Server is running!");
});

app.use("/api", router);

// Last line of defence: an error that slipped past a route becomes a 500, not a crash.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("Unhandled route error:", err);
  if (!res.headersSent) res.status(500).json({ error: "Something went wrong" });
});

export default app;
