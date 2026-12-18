import type { Request, Response, NextFunction } from "express";
import { config } from "../config.js";
import { userIdFromToken } from "../lib/verifyToken.js";

export interface AuthUser {
  userId: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthUser;
    }
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing authorization token" });
    return;
  }

  const userId = await userIdFromToken(header.slice(7));
  if (!userId) {
    res.status(401).json({ error: config.clerkSecretKey ? "Invalid or expired token" : "Invalid token (CLERK_SECRET_KEY not configured)" });
    return;
  }
  req.auth = { userId };
  next();
}
