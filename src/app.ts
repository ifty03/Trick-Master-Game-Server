import express from "express";
import cors from "cors";
import router from "./routes/index.js";
import { config } from "./config.js";

const app = express();

app.use(
  cors({
    origin: config.corsOrigin === "*" ? true : config.corsOrigin,
  })
);
app.use(express.json());

app.get("/", (req, res) => {
  res.send("CardGame Server is running!");
});

app.use("/api", router);

export default app;
