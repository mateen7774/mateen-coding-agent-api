import { z } from "zod";

const emailSchema = z
  .string({ required_error: "Email is required." })
  .trim()
  .min(1, "Email is required.")
  .max(254, "Email is too long.")
  .email("Enter a valid email address.");

const passwordSchema = z
  .string({ required_error: "Password is required." })
  .min(8, "Password must be at least 8 characters.")
  .max(128, "Password must not exceed 128 characters.");

export const registerAuthSchema = z.object({
  name: z
    .string({ required_error: "Full name is required." })
    .trim()
    .min(2, "Full name must contain at least 2 characters.")
    .max(80, "Full name must not exceed 80 characters."),
  email: emailSchema,
  password: passwordSchema,
}).strict();

export const loginAuthSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
}).strict();
