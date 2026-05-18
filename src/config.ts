import "dotenv/config";

export const config = {
  port: parseInt(process.env.PORT ?? "5000", 10),
  mongoUri: process.env.MONGODB_URI ?? "",
  clerkSecretKey: process.env.CLERK_SECRET_KEY ?? "",
  corsOrigin: process.env.CORS_ORIGIN ?? "*",
};

if (!config.mongoUri) {
  console.warn("MONGODB_URI is not set");
}
