// src/services/geminiFallback.ts
// Tries each Gemini model in turn, and waits when the per-minute limit is reached.
import { getGeminiModelCandidates } from "../config/llm.js";

// No new try starts later than this. Vercel stops a request after 60 seconds, and the
// traveler's next WhatsApp message waits only 30 seconds for this answer.
const LAST_TRY_AFTER_MS = 20_000;
const DEFAULT_LIMIT_WAIT_MS = 10_000;
const SHORT_PAUSE_MS = 2_000;

/** Gemini refused every model because of our plan's limits. */
export class GeminiLimitError extends Error {
  constructor(
    /** True when today's requests are used up, so trying again soon does not help. */
    readonly daily: boolean,
    cause: unknown
  ) {
    super(`Gemini ${daily ? "daily" : "per-minute"} limit reached`, { cause });
    this.name = "GeminiLimitError";
  }
}

export interface FallbackClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const realClock: FallbackClock = {
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function getMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTransientModelError(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  return /timed out|timeout|503|429|UNAVAILABLE|ECONNRESET|ETIMEDOUT|fetch failed|connection error|high demand/i.test(
    getMessage(err)
  );
}

/** Which limit was reached and how long Gemini asks us to wait, or null for other errors. */
function readLimit(err: unknown): { daily: boolean; waitMs: number } | null {
  const message = getMessage(err);
  if ((err as { status?: number } | null)?.status !== 429 && !message.startsWith("429")) return null;
  const seconds = message.match(/retryDelay\W+(\d+(?:\.\d+)?)s/)?.[1];
  return {
    daily: /PerDay/.test(message),
    waitMs: seconds ? Number(seconds) * 1000 : DEFAULT_LIMIT_WAIT_MS,
  };
}

/**
 * Runs one turn with the first Gemini model that answers. When all of them are at the
 * per-minute limit, waits as long as Gemini asks and tries again.
 */
export async function runWithGeminiFallback<T>(
  label: string,
  attempt: (modelName: string) => Promise<T>,
  models: string[] = getGeminiModelCandidates(),
  clock: FallbackClock = realClock
): Promise<T> {
  const startedAt = clock.now();
  const usedUpToday = new Set<string>();
  let paused = false;
  let candidates = models;

  for (;;) {
    let lastError: unknown;
    let waitMs = Infinity;
    for (const modelName of candidates) {
      try {
        return await attempt(modelName);
      } catch (err) {
        if (!isTransientModelError(err)) throw err;
        lastError = err;
        const limit = readLimit(err);
        if (limit?.daily) usedUpToday.add(modelName);
        else if (limit) waitMs = Math.min(waitMs, limit.waitMs);
        console.warn(`[${label}] Model '${modelName}' failed (${getMessage(err).slice(0, 300)}).`);
      }
    }

    const usable = models.filter((modelName) => !usedUpToday.has(modelName));
    if (usable.length === 0) throw new GeminiLimitError(true, lastError);

    if (waitMs !== Infinity) {
      // The extra time keeps several waiting travelers from trying at the same moment
      const pauseMs = waitMs + 300 + Math.random() * 700;
      if (clock.now() - startedAt + pauseMs > LAST_TRY_AFTER_MS) {
        throw new GeminiLimitError(false, lastError);
      }
      console.info(`[${label}] Per-minute limit reached; trying again in ${Math.round(pauseMs)} ms.`);
      await clock.sleep(pauseMs);
      candidates = usable;
      continue;
    }

    // When every model is busy, one short pause and a final attempt usually gets through
    if (paused) throw lastError;
    paused = true;
    await clock.sleep(SHORT_PAUSE_MS);
    candidates = [usable[1] ?? usable[0]];
  }
}
