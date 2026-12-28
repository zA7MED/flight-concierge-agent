// src/scripts/testGeminiFallback.ts
// Offline tests for waiting and trying again when Gemini refuses a request.
import assert from "node:assert/strict";
import { GeminiLimitError, runWithGeminiFallback } from "../services/geminiFallback.js";

const apiError = (status: number, message: string) => Object.assign(new Error(message), { status });
const limitError = (period: "Minute" | "Day", retryDelay: string) =>
  apiError(
    429,
    `429 [{"error":{"code":429,"message":"You exceeded your current quota","details":[{"violations":[{"quotaId":"GenerateRequestsPer${period}PerProjectPerModel-FreeTier"}]},{"retryDelay":"${retryDelay}"}]}}]`
  );

/** Plays the outcomes in order; a text is an answer. Time only passes while waiting. */
async function play(outcomes: Array<Error | string>, models = ["main", "backup"], tryMs = 0) {
  let time = 0;
  const tried: string[] = [];
  const waits: number[] = [];
  const result = await runWithGeminiFallback(
    "Test",
    async (modelName) => {
      tried.push(modelName);
      time += tryMs;
      const outcome = outcomes.shift();
      if (outcome === undefined) throw new Error("Too many tries");
      if (typeof outcome === "string") return outcome;
      throw outcome;
    },
    models,
    {
      now: () => time,
      sleep: async (ms) => {
        waits.push(ms);
        time += ms;
      },
    }
  ).catch((err: unknown) => err);
  return { result, tried, waits };
}

async function main() {
  console.warn = console.info = () => {};

  let run = await play(["ok"]);
  assert.deepEqual([run.result, run.tried, run.waits], ["ok", ["main"], []]);

  // The backup model answers at once, without waiting
  run = await play([limitError("Minute", "9s"), "ok"]);
  assert.deepEqual([run.result, run.tried, run.waits], ["ok", ["main", "backup"], []]);

  // Both at the limit: wait for the shorter time, then answer
  run = await play([limitError("Minute", "13.5s"), limitError("Minute", "9s"), "ok"]);
  assert.deepEqual([run.result, run.tried], ["ok", ["main", "backup", "main"]]);
  assert.equal(run.waits.length, 1);
  assert.ok(run.waits[0] >= 9000 && run.waits[0] <= 10_000, String(run.waits[0]));

  // A model without requests left today is not tried again
  run = await play([limitError("Minute", "5s"), limitError("Day", "30234s"), limitError("Minute", "5s"), "ok"]);
  assert.deepEqual([run.result, run.tried], ["ok", ["main", "backup", "main", "main"]]);

  // Too long to wait, also when several waits or slow tries add up: say so instead
  run = await play([limitError("Minute", "28s"), limitError("Minute", "25s")]);
  assert.ok(run.result instanceof GeminiLimitError && !run.result.daily);
  assert.deepEqual(run.waits, []);
  run = await play(Array.from({ length: 4 }, () => limitError("Minute", "12s")));
  assert.ok(run.result instanceof GeminiLimitError && !run.result.daily);
  assert.equal(run.waits.length, 1);
  run = await play([limitError("Minute", "12s"), limitError("Minute", "12s")], undefined, 5000);
  assert.ok(run.result instanceof GeminiLimitError);
  assert.deepEqual(run.waits, []);

  // Nothing left today: no waiting
  run = await play([limitError("Day", "30234s"), limitError("Day", "30234s")]);
  assert.ok(run.result instanceof GeminiLimitError && run.result.daily);
  assert.deepEqual(run.waits, []);

  // Other short problems: one pause and one last try, as before
  const busy = apiError(503, "503 high demand");
  run = await play([busy, busy, "ok"]);
  assert.deepEqual([run.result, run.tried, run.waits], ["ok", ["main", "backup", "backup"], [2000]]);
  run = await play([busy, busy, busy]);
  assert.equal(run.result, busy);
  run = await play([busy, busy, "ok"], ["main"]);
  assert.equal(run.result, busy);
  run = await play([busy, limitError("Day", "9s"), "ok"]);
  assert.deepEqual([run.result, run.tried], ["ok", ["main", "backup", "main"]]);

  // A mistake in our own code is reported at once
  const bug = new TypeError("x is undefined");
  run = await play([bug]);
  assert.deepEqual([run.result, run.tried], [bug, ["main"]]);

  console.log("All Gemini limit tests passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
