function limitMessage(message, maxLength = 300) {
  if (typeof message !== "string") {
    return "Unknown provider error.";
  }

  return message.length > maxLength
    ? `${message.slice(0, maxLength)}...`
    : message;
}

export function normaliseProviderError(
  provider,
  error,
) {
  const statusCode =
    Number.isInteger(error?.status)
      ? error.status
      : Number.isInteger(error?.statusCode)
        ? error.statusCode
        : null;

  return {
    provider,
    success: false,
    status: "unavailable",
    statusCode,
    code:
      error?.code ??
      error?.error?.type ??
      "AI_PROVIDER_ERROR",

    message: limitMessage(
      error?.message ??
        error?.error?.message,
    ),

    requestId:
      error?.request_id ??
      error?.requestId ??
      error?.headers?.["request-id"] ??
      null,
  };
}