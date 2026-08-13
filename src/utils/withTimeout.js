import { AppError } from "./AppError.js";

export async function withTimeout({
  promise,
  timeoutMs,
  provider,
}) {
  let timeoutId;

  const timeoutPromise = new Promise(
    (_, reject) => {
      timeoutId = setTimeout(() => {
        reject(
          new AppError(
            `${provider} request timed out after ${timeoutMs} ms.`,
            504,
            "AI_PROVIDER_TIMEOUT",
            {
              provider,
              timeoutMs,
            },
          ),
        );
      }, timeoutMs);

      timeoutId.unref?.();
    },
  );

  try {
    return await Promise.race([
      promise,
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}