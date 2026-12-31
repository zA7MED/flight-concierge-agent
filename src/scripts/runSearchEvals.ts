// src/scripts/runSearchEvals.ts
// Runs the Agent 1 cases in evals/test_cases.json against live Gemini, Duffel and Supabase.
// Usage: npm run eval:search [-- <text in case id>]
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { GeminiLimitError } from "../services/geminiFallback.js";
import {
  getDubaiToday,
  runSearchAgentTurn,
  type SearchAgentTurnResult,
} from "../agents/searchAgent.js";
import { getSavedProfileByPhone, upsertSession } from "../config/supabase.js";
import { detectDialect } from "../services/arabicDialect.js";
import { toPlainNumbers } from "../services/replyCheck.js";
import { getServiceFee } from "../services/trueCostRanker.js";
import type { EvalTestCase, SearchEvalChecks } from "../types.js";

const CASES_PATH = "evals/test_cases.json";
const RESULTS_PATH = "evals/search_results.json";
const RATE_LIMIT_WAIT_MS = 60_000;

type RunnableCase = EvalTestCase & { phoneNumber: string; checks: SearchEvalChecks };

interface CaseResult {
  id: string;
  category: EvalTestCase["category"];
  passed: boolean;
  problems: string[];
  models: string[];
  turnLatenciesMs: number[];
  searchLatenciesMs: number[];
}

function dateInDays(days: number): string {
  const date = new Date(`${getDubaiToday()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function fillDates(text: string): string {
  return text.replace(/\{\{today\+(\d+)\}\}/g, (_, days) => dateInDays(Number(days)));
}

async function resetSession(phoneNumber: string): Promise<void> {
  const savedProfile = await getSavedProfileByPhone(phoneNumber);
  await upsertSession({
    phoneNumber,
    language: savedProfile?.preferredLanguage ?? "en",
    activeAgent: "search_agent",
    savedProfile,
    lastSearchCriteria: null,
    lastRankedFlights: [],
    activeCheckoutSessionId: null,
    latestOrderId: null,
    updatedAt: new Date().toISOString(),
  });
}

function findProblems(testCase: RunnableCase, turns: SearchAgentTurnResult[]): string[] {
  const { checks } = testCase;
  const problems: string[] = [];
  const expectEqual = (label: string, actual: unknown, expected: unknown) => {
    if (actual !== expected) problems.push(`${label}: expected ${expected}, got ${actual}`);
  };

  const last = turns[turns.length - 1];
  const { session, reply } = last;
  const criteria = session.lastSearchCriteria;

  if (checks.asksFirst && turns[0].searchLatenciesMs.length > 0) {
    problems.push("searched before asking for the missing detail");
  }
  if (checks.asksFirst && !turns[0].reply.includes("• ")) {
    problems.push("did not list the missing details as bullets");
  }

  const called = new Set(
    last.history.flatMap((item) => (item.type === "function_call" ? [item.name] : []))
  );
  for (const name of testCase.expectedToolCalls) {
    if (!called.has(name)) problems.push(`did not call ${name}`);
  }
  for (const name of testCase.mustNotCallTools ?? []) {
    if (called.has(name)) problems.push(`called forbidden tool ${name}`);
  }

  expectEqual("language", session.language, checks.language);
  if (checks.dialect) {
    for (const [i, turn] of turns.entries()) {
      const dialect = detectDialect(turn.reply);
      if (dialect && dialect !== checks.dialect) {
        problems.push(`reply ${i + 1} is in ${dialect} Arabic, expected ${checks.dialect}`);
      }
    }
  }

  for (const [key, expected] of Object.entries(checks.criteria)) {
    expectEqual(key, criteria?.[key as keyof typeof criteria], expected);
  }
  expectEqual("departureDate", criteria?.departureDate, dateInDays(checks.departureInDays));
  expectEqual(
    "returnDate",
    criteria?.returnDate,
    checks.returnInDays === undefined ? undefined : dateInDays(checks.returnInDays)
  );

  if (session.lastRankedFlights.length === 0) problems.push("no flights returned");
  const plainReply = toPlainNumbers(reply);
  const isPremium = ["business", "first"].includes(criteria?.cabinClass ?? "");
  if (/true cost|الحقيقي/i.test(reply)) problems.push("reply says 'true cost'");
  for (const { rank, trueCost, returnFlight, flightNumber } of session.lastRankedFlights) {
    if (reply.includes(flightNumber)) problems.push(`option ${rank}: reply shows the flight number`);
    const sum = trueCost.baseFare + trueCost.mandatoryBagFee + trueCost.conciergeFee;
    if (Math.abs(sum - trueCost.totalTrueCost) > 0.005) {
      problems.push(`option ${rank}: parts add up to ${sum}, not ${trueCost.totalTrueCost}`);
    }
    const { baseFare, currency, mandatoryBagFee, conciergeFee } = trueCost;
    const possibleFees = (mandatoryBagFee > 0 ? [1, 2, 3, 4] : [0]).map((paidBags) =>
      getServiceFee(baseFare, currency, paidBags, isPremium)
    );
    if (!possibleFees.includes(conciergeFee)) {
      problems.push(`option ${rank}: service fee ${conciergeFee} is not one of ${possibleFees.join(", ")}`);
    }
    if (!plainReply.includes(String(trueCost.totalTrueCost))) {
      problems.push(`option ${rank}: reply does not show the total ${trueCost.totalTrueCost}`);
    }
    if (returnFlight && !reply.includes(returnFlight.departureTime.slice(11, 16))) {
      problems.push(`option ${rank}: reply does not show the return flight`);
    }
  }
  return problems;
}

async function runTurns(testCase: RunnableCase): Promise<SearchAgentTurnResult[]> {
  await resetSession(testCase.phoneNumber);
  const turns: SearchAgentTurnResult[] = [];
  for (const message of [testCase.userPrompt, ...(testCase.followUps ?? [])]) {
    turns.push(
      await runSearchAgentTurn(testCase.phoneNumber, fillDates(message), turns.at(-1)?.history)
    );
  }
  return turns;
}

async function runCase(testCase: RunnableCase): Promise<CaseResult> {
  let turns: SearchAgentTurnResult[] = [];
  let problems: string[];
  try {
    try {
      turns = await runTurns(testCase);
    } catch (err) {
      // Gemini's free tier allows 15 requests a minute; wait once for it to reset
      if (!(err instanceof GeminiLimitError) || err.daily) throw err;
      console.log(`[wait] ${testCase.id}: Gemini rate limit, retrying shortly`);
      await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_WAIT_MS));
      turns = await runTurns(testCase);
    }
    problems = findProblems(testCase, turns);
  } catch (err) {
    problems = [`run error: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`];
  }

  const passed = problems.length === 0;
  console.log(`[${passed ? "PASS" : "FAIL"}] ${testCase.id}`);
  for (const problem of problems) console.log(`       - ${problem}`);
  if (!passed) for (const turn of turns) console.log(`       reply: ${turn.reply.slice(0, 300)}`);

  return {
    id: testCase.id,
    category: testCase.category,
    passed,
    problems,
    models: [...new Set(turns.map((turn) => turn.modelUsed))],
    turnLatenciesMs: turns.map((turn) => turn.latencyMs),
    searchLatenciesMs: turns.flatMap((turn) => turn.searchLatenciesMs),
  };
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}

function summarizeLatency(values: number[]) {
  return { samples: values.length, p50Ms: percentile(values, 50), p95Ms: percentile(values, 95) };
}

async function main() {
  const filter = process.argv[2] ?? "";
  const cases = (JSON.parse(readFileSync(CASES_PATH, "utf8")) as EvalTestCase[]).filter(
    (c): c is RunnableCase => Boolean(c.checks && c.phoneNumber) && c.id.includes(filter)
  );

  // Cases for one traveler share a session row, so only different travelers run in parallel
  const lanes = [...new Set(cases.map((c) => c.phoneNumber))].map((phoneNumber) =>
    cases.filter((c) => c.phoneNumber === phoneNumber)
  );
  const results = (
    await Promise.all(
      lanes.map(async (lane) => {
        const laneResults: CaseResult[] = [];
        for (const testCase of lane) laneResults.push(await runCase(testCase));
        return laneResults;
      })
    )
  ).flat();

  const summary = {
    ranAt: new Date().toISOString(),
    passed: results.filter((r) => r.passed).length,
    total: results.length,
    searchLatency: summarizeLatency(results.flatMap((r) => r.searchLatenciesMs)),
    replyLatency: summarizeLatency(results.flatMap((r) => r.turnLatenciesMs)),
  };
  console.log(summary);

  if (!filter) {
    results.sort((a, b) => a.id.localeCompare(b.id));
    writeFileSync(RESULTS_PATH, `${JSON.stringify({ summary, results }, null, 2)}\n`);
    console.log(`Saved ${RESULTS_PATH}`);
  }
  if (summary.passed < summary.total) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Search evals failed to run:", err instanceof Error ? err.message : err);
  process.exit(1);
});
