/*
 * =========================================================
 * GEMINI GLOBAL REQUEST SCHEDULER
 * =========================================================
 *
 * Purpose:
 *
 * 1. Gemini API request burst control
 * 2. Requests Per Minute (RPM) control
 * 3. HTTP 429 automatic retry
 * 4. Temporary 5xx errors retry
 * 5. Retry-After respect
 * 6. Exponential backoff
 * 7. Random jitter
 * 8. Global queue across Engineering + Security
 *
 * IMPORTANT:
 *
 * Ye scheduler poore Node.js process ke liye shared hai.
 *
 * Engineering agent
 * Security agent
 * Repository analysis
 *
 * sab Gemini requests isi scheduler ke through jayengi.
 */


/*
 * =========================================================
 * ENV INTEGER HELPER
 * =========================================================
 */

function readIntegerEnvironmentValue({
  name,
  defaultValue,
  minimum,
  maximum,
}) {
  const parsed =
    Number.parseInt(
      process.env[name] ?? "",
      10,
    );

  if (!Number.isInteger(parsed)) {
    return defaultValue;
  }

  return Math.max(
    minimum,
    Math.min(
      maximum,
      parsed,
    ),
  );
}


/*
 * =========================================================
 * CONFIGURATION
 * =========================================================
 */


/*
 * Example:
 *
 * GEMINI_MAX_RPM=20
 *
 * Means maximum approximately 20 requests/minute.
 */
const MAX_REQUESTS_PER_MINUTE =
  readIntegerEnvironmentValue({
    name:
      "GEMINI_MAX_RPM",

    defaultValue:
      20,

    minimum:
      1,

    maximum:
      1000,
  });


/*
 * Ek failed Gemini request maximum
 * kitni baar retry hogi.
 */
const MAX_RETRIES =
  readIntegerEnvironmentValue({
    name:
      "GEMINI_MAX_RETRIES",

    defaultValue:
      5,

    minimum:
      0,

    maximum:
      10,
  });


/*
 * First retry delay.
 *
 * 2000 = 2 seconds
 */
const RETRY_BASE_MS =
  readIntegerEnvironmentValue({
    name:
      "GEMINI_RETRY_BASE_MS",

    defaultValue:
      2000,

    minimum:
      500,

    maximum:
      30000,
  });


/*
 * Maximum retry delay.
 *
 * 60000 = 60 seconds
 */
const RETRY_MAX_MS =
  readIntegerEnvironmentValue({
    name:
      "GEMINI_RETRY_MAX_MS",

    defaultValue:
      60000,

    minimum:
      5000,

    maximum:
      120000,
  });


/*
 * Random delay add karte hain
 * taake multiple retries exactly
 * same millisecond par na hon.
 */
const RETRY_JITTER_MS =
  readIntegerEnvironmentValue({
    name:
      "GEMINI_RETRY_JITTER_MS",

    defaultValue:
      500,

    minimum:
      0,

    maximum:
      5000,
  });


/*
 * =========================================================
 * MINIMUM REQUEST INTERVAL
 * =========================================================
 *
 * Example:
 *
 * GEMINI_MAX_RPM = 20
 *
 * 60,000 / 20
 *
 * = 3000ms
 *
 * Yani Gemini requests ke darmiyan
 * minimum approximately 3 seconds.
 */

const MIN_REQUEST_INTERVAL_MS =
  Math.ceil(
    60000 /
      MAX_REQUESTS_PER_MINUTE,
  );


/*
 * =========================================================
 * GLOBAL STATE
 * =========================================================
 */


/*
 * Promise chain.
 *
 * Iski wajah se Gemini attempts
 * queue mein sequentially execute honge.
 */
let queueTail =
  Promise.resolve();


/*
 * Last Gemini request kab start hui.
 */
let lastRequestStartedAt =
  0;


/*
 * Agar Gemini 429 ke sath bole:
 *
 * Retry in 40 seconds
 *
 * to global Gemini queue ko bhi
 * temporarily block karenge.
 */
let blockedUntil =
  0;


/*
 * =========================================================
 * INTERNAL METRICS
 * =========================================================
 *
 * Dissertation ke liye useful.
 *
 * Frontend par directly expose mat karna.
 */

const schedulerMetrics = {
  attemptedRequests:
    0,

  successfulRequests:
    0,

  failedRequests:
    0,

  retriedRequests:
    0,

  rateLimitErrors:
    0,

  temporaryErrors:
    0,
};


/*
 * =========================================================
 * SLEEP
 * =========================================================
 */

function sleep(milliseconds) {
  return new Promise(
    (resolve) => {
      setTimeout(
        resolve,
        milliseconds,
      );
    },
  );
}


/*
 * =========================================================
 * ERROR STATUS
 * =========================================================
 */

function getErrorStatus(error) {
  const candidates = [
    error?.status,
    error?.statusCode,

    error?.response
      ?.status,

    error?.cause
      ?.status,
  ];


  for (
    const candidate
    of candidates
  ) {
    const numericStatus =
      Number(candidate);


    if (
      Number.isInteger(
        numericStatus,
      )
    ) {
      return numericStatus;
    }
  }


  return null;
}


/*
 * =========================================================
 * ERROR MESSAGE
 * =========================================================
 */

function getErrorMessage(error) {
  if (
    typeof error?.message ===
    "string"
  ) {
    return error.message;
  }


  try {
    return JSON.stringify(
      error,
    );
  } catch {
    return String(
      error ?? "",
    );
  }
}


/*
 * =========================================================
 * RATE LIMIT ERROR?
 * =========================================================
 */

function isRateLimitError(error) {
  const status =
    getErrorStatus(
      error,
    );


  if (status === 429) {
    return true;
  }


  const message =
    getErrorMessage(
      error,
    )
      .toLowerCase();


  return (
    message.includes(
      "rate limit",
    ) ||
    message.includes(
      "quota exceeded",
    ) ||
    message.includes(
      "resource_exhausted",
    ) ||
    message.includes(
      "resource exhausted",
    )
  );
}


/*
 * =========================================================
 * RETRYABLE ERROR?
 * =========================================================
 */

function isRetryableGeminiError(
  error,
) {
  const status =
    getErrorStatus(
      error,
    );


  /*
   * HTTP temporary errors.
   */
  if (
    [
      408,
      429,
      500,
      502,
      503,
      504,
    ].includes(
      status,
    )
  ) {
    return true;
  }


  const message =
    getErrorMessage(
      error,
    )
      .toLowerCase();


  /*
   * SDK / network / Gemini temporary errors.
   */
  const retryablePatterns = [
    "rate limit",

    "quota exceeded",

    "resource_exhausted",

    "resource exhausted",

    "temporarily unavailable",

    "service unavailable",

    "fetch failed",

    "network error",

    "econnreset",

    "etimedout",

    "eai_again",

    "socket hang up",

    "typeerror: unusable",

    "unexpected http client error",
  ];


  return retryablePatterns.some(
    (pattern) =>
      message.includes(
        pattern,
      ),
  );
}


/*
 * =========================================================
 * READ RETRY-AFTER HEADER
 * =========================================================
 */

function readRetryAfterHeader(
  error,
) {
  const headers =
    error?.response
      ?.headers ??
    error?.headers;


  /*
   * Fetch / Headers object.
   */
  if (
    typeof headers?.get ===
    "function"
  ) {
    return (
      headers.get(
        "retry-after",
      ) ??
      headers.get(
        "Retry-After",
      )
    );
  }


  /*
   * Plain JavaScript object.
   */
  if (
    headers &&
    typeof headers ===
      "object"
  ) {
    return (
      headers[
        "retry-after"
      ] ??
      headers[
        "Retry-After"
      ] ??
      null
    );
  }


  return null;
}


/*
 * =========================================================
 * PARSE RETRY DELAY
 * =========================================================
 */

function parseRetryAfterMilliseconds(
  error,
) {
  /*
   * -------------------------------------------------------
   * Retry-After HTTP header
   * -------------------------------------------------------
   */

  const retryAfterHeader =
    readRetryAfterHeader(
      error,
    );


  if (retryAfterHeader) {
    /*
     * Retry-After:
     * 30
     *
     * means 30 seconds.
     */
    const seconds =
      Number(
        retryAfterHeader,
      );


    if (
      Number.isFinite(
        seconds,
      ) &&
      seconds >= 0
    ) {
      return Math.ceil(
        seconds *
          1000,
      );
    }


    /*
     * Retry-After HTTP date bhi ho sakta hai.
     */
    const retryDate =
      new Date(
        retryAfterHeader,
      ).getTime();


    if (
      Number.isFinite(
        retryDate,
      )
    ) {
      return Math.max(
        0,
        retryDate -
          Date.now(),
      );
    }
  }


  /*
   * -------------------------------------------------------
   * Gemini error message
   * -------------------------------------------------------
   *
   * Example:
   *
   * Please retry in 41.729554936s.
   */

  const message =
    getErrorMessage(
      error,
    );


  const secondsMatch =
    message.match(
      /retry\s+in\s+([\d.]+)\s*s/i,
    );


  if (secondsMatch) {
    const seconds =
      Number(
        secondsMatch[1],
      );


    if (
      Number.isFinite(
        seconds,
      ) &&
      seconds >= 0
    ) {
      return Math.ceil(
        seconds *
          1000,
      );
    }
  }


  return null;
}


/*
 * =========================================================
 * CALCULATE RETRY DELAY
 * =========================================================
 */

function calculateRetryDelay({
  error,
  attempt,
}) {
  /*
   * Agar Gemini ne exact Retry-After diya hai
   * to usko priority denge.
   */
  const providerDelay =
    parseRetryAfterMilliseconds(
      error,
    );


  if (
    providerDelay !==
    null
  ) {
    /*
     * Additional 500ms safety buffer.
     */
    return Math.min(
      providerDelay +
        500,

      RETRY_MAX_MS,
    );
  }


  /*
   * Exponential backoff:
   *
   * Retry 1 = 2s
   * Retry 2 = 4s
   * Retry 3 = 8s
   * Retry 4 = 16s
   * Retry 5 = 32s
   */

  const exponentialDelay =
    RETRY_BASE_MS *
    2 ** attempt;


  const cappedDelay =
    Math.min(
      exponentialDelay,
      RETRY_MAX_MS,
    );


  /*
   * Random jitter.
   */
  const jitter =
    RETRY_JITTER_MS === 0
      ? 0
      : Math.floor(
          Math.random() *
            RETRY_JITTER_MS,
        );


  return (
    cappedDelay +
    jitter
  );
}


/*
 * =========================================================
 * WAIT FOR SAFE GEMINI SLOT
 * =========================================================
 */

async function waitForSafeRequestSlot() {
  const now =
    Date.now();


  /*
   * RPM ki wajah se earliest allowed request.
   */
  const earliestByRate =
    lastRequestStartedAt +
    MIN_REQUEST_INTERVAL_MS;


  /*
   * 429 global block bhi respect karenge.
   */
  const earliestAllowedTime =
    Math.max(
      earliestByRate,
      blockedUntil,
    );


  const waitMilliseconds =
    Math.max(
      0,
      earliestAllowedTime -
        now,
    );


  if (
    waitMilliseconds >
    0
  ) {
    await sleep(
      waitMilliseconds,
    );
  }
}


/*
 * =========================================================
 * ENQUEUE ONE GEMINI ATTEMPT
 * =========================================================
 *
 * IMPORTANT:
 *
 * Ye ek API ATTEMPT ko queue karta hai.
 *
 * Agar attempt fail ho aur retry ho,
 * retry bhi dobara isi queue se guzregi.
 */

function enqueueGeminiAttempt(
  requestFunction,
) {
  const run =
    queueTail.then(
      async () => {
        /*
         * Safe time slot ka wait.
         */
        await waitForSafeRequestSlot();


        /*
         * Current request start time.
         */
        lastRequestStartedAt =
          Date.now();


        schedulerMetrics
          .attemptedRequests +=
          1;


        /*
         * Actual Gemini request.
         */
        return requestFunction();
      },
    );


  /*
   * Important:
   *
   * Agar ek request fail ho jaye
   * to poori future queue reject state
   * mein nahi rehni chahiye.
   */
  queueTail =
    run.catch(
      () => undefined,
    );


  return run;
}


/*
 * =========================================================
 * PUBLIC SCHEDULER FUNCTION
 * =========================================================
 *
 * Example:
 *
 * const interaction =
 *   await scheduleGeminiRequest({
 *
 *     operation:
 *       "engineering:file.js",
 *
 *     request: () =>
 *       geminiClient.interactions.create(...)
 *   });
 */

export async function scheduleGeminiRequest({
  request,
  operation =
    "gemini-request",
}) {
  if (
    typeof request !==
    "function"
  ) {
    throw new TypeError(
      "Gemini scheduler request must be a function.",
    );
  }


  let lastError =
    null;


  /*
   * Attempt 0 = original call
   *
   * MAX_RETRIES=5
   *
   * Total maximum attempts = 6
   */
  for (
    let attempt = 0;
    attempt <=
      MAX_RETRIES;
    attempt += 1
  ) {
    try {
      /*
       * Request safely queue karo.
       */
      const result =
        await enqueueGeminiAttempt(
          request,
        );


      schedulerMetrics
        .successfulRequests +=
        1;


      return result;
    } catch (error) {
      lastError =
        error;


      const retryable =
        isRetryableGeminiError(
          error,
        );


      /*
       * Example:
       *
       * 400 invalid request
       * 401 invalid API key
       * 403 permission
       *
       * In errors ko retry karne ka faida nahi.
       */
      if (!retryable) {
        schedulerMetrics
          .failedRequests +=
          1;


        throw error;
      }


      /*
       * Rate limit metrics.
       */
      if (
        isRateLimitError(
          error,
        )
      ) {
        schedulerMetrics
          .rateLimitErrors +=
          1;
      } else {
        schedulerMetrics
          .temporaryErrors +=
          1;
      }


      /*
       * Retry limit exhausted.
       */
      if (
        attempt >=
        MAX_RETRIES
      ) {
        schedulerMetrics
          .failedRequests +=
          1;


        console.error(
          `[Gemini Scheduler] ${operation} permanently failed after ${attempt + 1} attempts.`,
        );


        throw error;
      }


      schedulerMetrics
        .retriedRequests +=
        1;


      /*
       * Retry delay calculate.
       */
      const retryDelay =
        calculateRetryDelay({
          error,
          attempt,
        });


      /*
       * ===================================================
       * GLOBAL RATE LIMIT BLOCK
       * ===================================================
       *
       * Agar Gemini 429 deta hai,
       *
       * sirf current request ko nahi,
       * poori Gemini queue ko temporarily
       * pause karenge.
       */

      if (
        isRateLimitError(
          error,
        )
      ) {
        blockedUntil =
          Math.max(
            blockedUntil,

            Date.now() +
              retryDelay,
          );
      }


      console.warn(
        `[Gemini Scheduler] ${operation} temporarily failed. Retry ${attempt + 1}/${MAX_RETRIES} in ${retryDelay}ms.`,
      );


      /*
       * Current request retry se pehle wait.
       */
      await sleep(
        retryDelay,
      );
    }
  }


  /*
   * Normally code yahan reach nahi karega.
   */
  schedulerMetrics
    .failedRequests +=
    1;


  throw lastError;
}


/*
 * =========================================================
 * GET SCHEDULER METRICS
 * =========================================================
 *
 * Dissertation/testing ke liye.
 *
 * Example:
 *
 * {
 *   attemptedRequests: 100,
 *   successfulRequests: 96,
 *   retriedRequests: 4,
 *   rateLimitErrors: 2
 * }
 */

export function getGeminiSchedulerMetrics() {
  return {
    ...schedulerMetrics,

    configuredMaxRpm:
      MAX_REQUESTS_PER_MINUTE,

    minimumRequestIntervalMs:
      MIN_REQUEST_INTERVAL_MS,

    maxRetries:
      MAX_RETRIES,

    blockedUntil:
      blockedUntil >
      Date.now()
        ? new Date(
            blockedUntil,
          ).toISOString()
        : null,
  };
}


/*
 * =========================================================
 * OPTIONAL RESET FOR TESTING
 * =========================================================
 *
 * Production API mein expose mat karna.
 *
 * Automated tests ke liye useful ho sakta hai.
 */

export function resetGeminiSchedulerMetrics() {
  schedulerMetrics
    .attemptedRequests =
    0;

  schedulerMetrics
    .successfulRequests =
    0;

  schedulerMetrics
    .failedRequests =
    0;

  schedulerMetrics
    .retriedRequests =
    0;

  schedulerMetrics
    .rateLimitErrors =
    0;

  schedulerMetrics
    .temporaryErrors =
    0;
}