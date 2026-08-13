import { Router } from "express";
import {
  getCurrentAuthUserController,
  loginAuthController,
  logoutAuthController,
  registerAuthController,
} from "../controllers/authController.js";
import { authenticateRequestMiddleware } from "../middlewares/authenticateRequestMiddleware.js";

const authRouter = Router();

authRouter.post("/register", registerAuthController);
authRouter.post("/login", loginAuthController);
authRouter.get("/me", authenticateRequestMiddleware, getCurrentAuthUserController);
authRouter.post("/logout", authenticateRequestMiddleware, logoutAuthController);

export default authRouter;
