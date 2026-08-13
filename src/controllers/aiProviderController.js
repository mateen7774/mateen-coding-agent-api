import { testAiProviders } from "../services/aiProviderHealthService.js";

export async function testAiProvidersController(
  req,
  res,
  next,
) {
  try {
    const result = await testAiProviders();

    res.status(result.success ? 200 : 503).json({
      success: result.success,
      message: result.success
        ? "Gemini AI provider is available."
        : "Gemini AI provider is unavailable.",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}