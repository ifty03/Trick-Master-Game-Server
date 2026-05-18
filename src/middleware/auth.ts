import type { Request, Response, NextFunction } from "express";
import { verifyToken } from "@clerk/backend";
import { config } from "../config.js";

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

  const token = header.slice(7);

  if (!config.clerkSecretKey) {
    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      req.auth = { userId: payload.sub as string };
      next();
      return;
    } catch {
      res.status(401).json({ error: "Invalid token (CLERK_SECRET_KEY not configured)" });
      return;
    }
  }

  try {
    const verified = await verifyToken(token, { secretKey: config.clerkSecretKey });
    req.auth = { userId: verified.sub };
    next();
  } catch (e) {
    console.error("Auth error:", e);
    res.status(401).json({ error: "Invalid or expired token" });
  }
}
