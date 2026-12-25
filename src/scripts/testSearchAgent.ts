// src/scripts/testSearchAgent.ts
import "dotenv/config";
import assert from "node:assert/strict";
import { runSearchAgentTurn } from "../agents/searchAgent.js";

async function runSinglePrompt(phone: string, prompt: string) {
  console.log(`Testing SearchAgent for ${phone}...`);
  console.log(`Prompt: ${prompt}\n`);

  const result = await runSearchAgentTurn(phone, prompt);

  console.log(
    `Reply (${result.latencyMs}ms, model=${result.modelUsed}, lang=${result.session.language}):\n${result.reply}\n`
  );
  console.log("Search criteria:", result.session.lastSearchCriteria);
  console.log(
    "Persisted Top-2 ranked flights count:",
    result.session.lastRankedFlights.length
  );
  if (result.session.lastRankedFlights.length > 0) {
    console.log(
      result.session.lastRankedFlights.map((f) => ({
        rank: f.rank,
        airline: f.airlineName,
        flightNumber: f.flightNumber,
        stops: f.stops,
        totalTrueCost: `${f.trueCost.totalTrueCost} ${f.trueCost.currency}`,
      }))
    );
  }
}

async function runSuite() {
  console.log("=== Day 2 SearchAgent Verification Suite ===\n");

  // Scenario 1: Gulf Arabic single-turn (Ahmed)
  console.log("--- Scenario 1: Gulf Arabic (Ahmed) ---");
  const s1 = await runSearchAgentTurn(
    "whatsapp:+971501234567",
    "ابي رحلة من دبي للندن بكرة الصبح مع شنطة"
  );
  console.log(`[S1] model=${s1.modelUsed}, latency=${s1.latencyMs}ms, lang=${s1.session.language}`);
  console.log(s1.reply + "\n");
  assert.equal(s1.session.language, "ar");
  assert.equal(s1.session.lastSearchCriteria?.originIata, "DXB");
  assert.equal(s1.session.lastSearchCriteria?.destinationIata, "LHR");
  assert.equal(s1.session.lastSearchCriteria?.checkedBags, 1);
  assert.equal(s1.session.lastSearchCriteria?.returnDate, undefined, "S1 is one-way");
  assert.ok(s1.session.lastRankedFlights.length > 0, "Scenario 1 should persist ranked flights");

  // Scenario 2: English direct flight (Sara)
  console.log("--- Scenario 2: English Direct Flight (Sara) ---");
  const s2 = await runSearchAgentTurn(
    "whatsapp:+971509876543",
    "Find me a direct economy flight from Dubai to London tomorrow with 1 checked bag"
  );
  console.log(`[S2] model=${s2.modelUsed}, latency=${s2.latencyMs}ms, lang=${s2.session.language}`);
  console.log(s2.reply + "\n");
  assert.equal(s2.session.language, "en");
  assert.equal(s2.session.lastSearchCriteria?.originIata, "DXB");
  assert.equal(s2.session.lastSearchCriteria?.destinationIata, "LHR");
  assert.equal(s2.session.lastSearchCriteria?.nonStopOnly, true);
  assert.equal(s2.session.lastSearchCriteria?.returnDate, undefined, "S2 is one-way");
  assert.ok(s2.session.lastRankedFlights.length > 0, "Scenario 2 should persist ranked flights");

  // Scenario 3: Multi-turn Gulf Arabic slot-filling (Ahmed)
  console.log("--- Scenario 3: Multi-Turn Gulf Arabic Slot-Filling ---");
  const turn1 = await runSearchAgentTurn(
    "whatsapp:+971501234567",
    "أبغى رحلة لإسطنبول"
  );
  console.log(`[S3 Turn 1] (${turn1.latencyMs}ms): ${turn1.reply}`);

  const turn2 = await runSearchAgentTurn(
    "whatsapp:+971501234567",
    "من الرياض بعد بكرة بدون شنط",
    turn1.history
  );
  console.log(`[S3 Turn 2] (${turn2.latencyMs}ms): ${turn2.reply}\n`);
  assert.equal(turn2.session.lastSearchCriteria?.originIata, "RUH");
  assert.equal(turn2.session.lastSearchCriteria?.destinationIata, "IST");
  assert.equal(turn2.session.lastSearchCriteria?.checkedBags, 0);
  assert.equal(turn2.session.lastSearchCriteria?.returnDate, undefined, "S3 is one-way");
  assert.ok(turn2.session.lastRankedFlights.length > 0, "Scenario 3 should persist ranked flights");

  // Scenario 4: Egyptian Arabic (Sara - Egypt -> Dubai)
  console.log("--- Scenario 4: Egyptian Arabic (Sara) ---");
  const s4 = await runSearchAgentTurn(
    "whatsapp:+971509876543",
    "عايز طيارة من القاهرة لدبي بعد بكرة بليل من غير ترانزيت بشنطة"
  );
  console.log(`[S4] model=${s4.modelUsed}, latency=${s4.latencyMs}ms, lang=${s4.session.language}`);
  console.log(s4.reply + "\n");
  assert.equal(s4.session.language, "ar");
  assert.equal(s4.session.lastSearchCriteria?.originIata, "CAI");
  assert.equal(s4.session.lastSearchCriteria?.destinationIata, "DXB");
  assert.equal(s4.session.lastSearchCriteria?.nonStopOnly, true);
  assert.equal(s4.session.lastSearchCriteria?.checkedBags, 1);
  assert.equal(s4.session.lastSearchCriteria?.returnDate, undefined, "S4 is one-way");
  assert.equal(s4.session.lastSearchCriteria?.preferredTimeWindow, "evening");
  assert.ok(s4.session.lastRankedFlights.length > 0, "Scenario 4 should persist ranked flights");

  console.log("All 4 SearchAgent verification scenarios passed!");
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--suite")) {
    await runSuite();
    return;
  }

  const phone = args[0] ?? "whatsapp:+971501234567";
  const prompt =
    args[1] ?? "ابي رحلة من دبي للندن بكرة الصبح مع شنطة";
  await runSinglePrompt(phone, prompt);
}

main().catch((err) => {
  console.error("SearchAgent test failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
