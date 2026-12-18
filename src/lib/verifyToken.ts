import { verifyToken } from "@clerk/backend";
import { config } from "../config.js";

/**
 * The Clerk user id in a session token, or null if the token is not valid.
 * Without CLERK_SECRET_KEY (local development) the token is decoded but not verified.
 */
export async function userIdFromToken(token: string): Promise<string | null> {
  if (!config.clerkSecretKey) {
    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      return typeof payload.sub === "string" ? payload.sub : null;
    } catch {
      return null;
    }
  }
  try {
    const verified = await verifyToken(token, { secretKey: config.clerkSecretKey });
    return verified.sub ?? null;
  } catch {
    return null;
  }
}
