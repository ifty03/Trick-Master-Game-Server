import { Router } from "express";
import profilesRouter from "./profiles.js";
import roomsRouter from "./rooms.js";
import gameRouter from "./game.js";
import historyRouter from "./history.js";
import adminRouter from "./admin.js";
import reportsRouter from "./reports.js";
import clientErrorsRouter from "./clientErrors.js";
import friendsRouter from "./friends.js";
import ratingsRouter from "./ratings.js";

const router = Router();

router.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

router.use("/profiles", profilesRouter);
router.use("/rooms", roomsRouter);
router.use("/game", gameRouter);
router.use("/history", historyRouter);
router.use("/admin", adminRouter);
router.use("/reports", reportsRouter);
router.use("/client-errors", clientErrorsRouter);
router.use("/friends", friendsRouter);
router.use("/ratings", ratingsRouter);

export default router;
