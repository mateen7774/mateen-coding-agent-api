import { Router } from "express";

import { testAiProvidersController } from "../controllers/aiProviderController.js";

const aiRouter = Router();

aiRouter.post(
  "/providers/test",
  testAiProvidersController,
);

export default aiRouter;