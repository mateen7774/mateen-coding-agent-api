function requireEnvironmentVariable(name) {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(
      `${name} environment variable is required.`,
    );
  }

  return value;
}

function parsePositiveInteger(name, fallbackValue) {
  const rawValue =
    process.env[name]?.trim() ??
    String(fallbackValue);

  const parsedValue = Number.parseInt(
    rawValue,
    10,
  );

  if (
    !Number.isInteger(parsedValue) ||
    parsedValue <= 0
  ) {
    throw new Error(
      `${name} must be a positive integer.`,
    );
  }

  return parsedValue;
}

export const aiConfig = {
  gemini: {
    apiKey:
      process.env.GEMINI_API_KEY,

    model:
      process.env.GEMINI_MODEL ??
      "gemini-3.1-flash-lite",
  },

  providerTimeoutMs:
    Number(
      process.env.AI_PROVIDER_TIMEOUT_MS ||
      120000,
    ),
};