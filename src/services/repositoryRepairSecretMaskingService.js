function createSecretMaskingError(message, statusCode, code, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.details = details;
  return error;
}

function countOccurrences(value, needle) {
  if (!needle) return 0;

  let count = 0;
  let index = 0;

  while (true) {
    index = value.indexOf(needle, index);
    if (index === -1) return count;
    count += 1;
    index += needle.length;
  }
}

function isDynamicSecretReference(value) {
  const trimmed = String(value ?? "").trim();

  return (
    trimmed.startsWith("${{") ||
    trimmed.startsWith("${") ||
    trimmed.startsWith("process.env.") ||
    trimmed.startsWith("Deno.env.") ||
    trimmed.startsWith("os.environ") ||
    trimmed.startsWith("os.getenv") ||
    trimmed.startsWith("env.") ||
    trimmed.startsWith("ENV[") ||
    trimmed.startsWith("System.getenv")
  );
}

export function maskHighConfidenceSecretsForRepair(source) {
  let maskedSource = String(source ?? "");
  const secrets = [];
  let nextIndex = 1;

  const addSecret = (secretValue) => {
    const placeholder = `__AI_REPAIR_SECRET_${String(nextIndex).padStart(4, "0")}__`;
    nextIndex += 1;
    secrets.push({ placeholder, secretValue });
    return placeholder;
  };

  /*
   * Quoted high-signal secret assignments. The quote characters are kept,
   * so the masked source remains syntactically shaped like the original.
   */
  maskedSource = maskedSource.replace(
    /((?:password|passwd|secret|token|api[_-]?key|private[_-]?key)\s*[:=]\s*)(["'])([^"'\r\n]{6,})(\2)/gi,
    (fullMatch, prefix, quote, rawValue, closingQuote) => {
      if (isDynamicSecretReference(rawValue)) return fullMatch;
      return `${prefix}${quote}${addSecret(rawValue)}${closingQuote}`;
    },
  );

  /*
   * Unquoted long credential-like assignments. Dynamic environment
   * references are deliberately preserved.
   */
  maskedSource = maskedSource.replace(
    /((?:password|passwd|secret|token|api[_-]?key|private[_-]?key)\s*[:=]\s*)([A-Za-z0-9_+\/.=-]{12,})(?=\s*(?:[,;}#]|$))/gim,
    (fullMatch, prefix, rawValue) => {
      if (isDynamicSecretReference(rawValue)) return fullMatch;
      return `${prefix}${addSecret(rawValue)}`;
    },
  );

  const tokenPatterns = [
    /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    /\bsk-ant-[0-9A-Za-z_-]{20,}\b/g,
    /\bsk-proj-[0-9A-Za-z_-]{20,}\b/g,
    /\bgithub_pat_[0-9A-Za-z_]{20,}\b/g,
    /\bgh[pousr]_[0-9A-Za-z_]{20,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
  ];

  for (const pattern of tokenPatterns) {
    maskedSource = maskedSource.replace(pattern, (secretValue) =>
      addSecret(secretValue),
    );
  }

  return {
    maskedSource,
    secrets,
    placeholders: secrets.map((item) => item.placeholder),
  };
}

export function restoreMaskedSecretsFromRepair({ repairedCode, secrets }) {
  let restored = String(repairedCode ?? "");

  for (const secret of secrets ?? []) {
    const occurrences = countOccurrences(restored, secret.placeholder);

    if (occurrences !== 1) {
      throw createSecretMaskingError(
        "Gemini did not preserve a protected secret placeholder exactly once.",
        409,
        "GEMINI_REPAIR_SECRET_PLACEHOLDER_MISMATCH",
        {
          placeholder: secret.placeholder,
          occurrences,
        },
      );
    }

    restored = restored.replace(secret.placeholder, secret.secretValue);
  }

  return restored;
}
