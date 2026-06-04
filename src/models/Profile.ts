import mongoose, { Schema } from "mongoose";

const profileSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, unique: true, index: true },
    username: { type: String, required: true },
    email: { type: String, default: "" },
    avatarUrl: { type: String, default: "" },
  },
  { timestamps: true }
);

export const Profile = mongoose.model("Profile", profileSchema);
