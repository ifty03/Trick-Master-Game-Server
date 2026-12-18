import "dotenv/config";

export const config = {
  port: parseInt(process.env.PORT ?? "5000", 10),
  mongoUri: process.env.MONGODB_URI ?? "",
  clerkSecretKey: process.env.CLERK_SECRET_KEY ?? "",
  corsOrigin: process.env.CORS_ORIGIN ?? "*",
  /** Refuse sockets without a valid sign-in token. Turn on once old app versions are gone. */
  requireSocketAuth: process.env.REQUIRE_SOCKET_AUTH === "true",
  /** Oldest app protocol allowed to connect; older apps are told to update. 0 allows every app. */
  /** Key for the owner-only /api/admin endpoints (header x-admin-key). Unset: they are off. */
  adminKey: process.env.ADMIN_KEY ?? "",
  minProtocol: parseInt(process.env.MIN_PROTOCOL ?? "0", 10) || 0,
};

if (!config.mongoUri) {
  console.warn("MONGODB_URI is not set");
}
