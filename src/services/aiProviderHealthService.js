import { aiConfig } from "../config/aiConfig.js";
import { geminiClient } from "../clients/geminiClient.js";

import { withTimeout } from "../utils/withTimeout.js";
import { normaliseProviderError } from "../utils/normaliseProviderError.js";


async function testGeminiProvider() {
  const startedAt =
    Date.now();

  const interaction =
    await withTimeout({
      provider:
        "gemini",

      timeoutMs:
        aiConfig.providerTimeoutMs,

      promise:
        geminiClient.interactions.create({
          model:
            aiConfig.gemini.model,

          input:
            "Reply with exactly: AI_PROVIDER_OK",

          store:
            false,
        }),
    });

  const text =
    interaction
      ?.output_text
      ?.trim();

  if (!text) {
    throw new Error(
      "Gemini returned an empty response.",
    );
  }

  return {
    provider:
      "gemini",

    success:
      true,

    status:
      "available",

    model:
      aiConfig.gemini.model,

    latencyMs:
      Date.now() -
      startedAt,

    responsePreview:
      text.slice(
        0,
        80,
      ),
  };
}


export async function testAiProviders() {
  const results =
    [];

  /*
   * Ab sirf Gemini provider hai.
   */
  try {
    const geminiResult =
      await testGeminiProvider();

    results.push(
      geminiResult,
    );
  } catch (error) {
    results.push(
      normaliseProviderError(
        "gemini",
        error,
      ),
    );
  }


  const availableCount =
    results.filter(
      (result) =>
        result.success ===
        true,
    ).length;

  /*
   * Hardcoded 1 nahi.
   * Array se dynamically calculate.
   */
  const totalProviderCount =
    results.length;


  let status;

  if (
    availableCount ===
    totalProviderCount
  ) {
    status =
      "all-providers-available";
  } else {
    status =
      "all-providers-unavailable";
  }


  return {
    success:
      availableCount ===
      totalProviderCount,

    status,

    availableCount,

    totalProviderCount,

    executionOrder: [
      "gemini",
    ],

    providers:
      results,
  };
}