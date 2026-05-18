import { Router } from "express";
import profilesRouter from "./profiles.js";
import roomsRouter from "./rooms.js";
import gameRouter from "./game.js";

const router = Router();

router.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

router.use("/profiles", profilesRouter);
router.use("/rooms", roomsRouter);
router.use("/game", gameRouter);

export default router;
