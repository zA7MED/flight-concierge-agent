// src/scripts/testTravelerEvidence.ts
import assert from "node:assert/strict";
import { findUnsupportedDetails, type TravelerWords } from "../services/travelerEvidence.js";
import type { SearchCriteria } from "../types.js";

const criteria: SearchCriteria = {
  originIata: "RUH",
  destinationIata: "DXB",
  departureDate: "2026-12-26",
  cabinClass: "economy",
  checkedBags: 1,
};
const words = (overrides: Partial<TravelerWords> = {}): TravelerWords => ({
  origin: null,
  destination: "لدبي",
  departureDate: "بكرة",
  returnTrip: null,
  ...overrides,
});
const noOrigin = ["ابي رحلة لدبي بكرة الصبح مع شنطة"];

// A guessed origin is rejected whether it is left out, invented, or copied from the destination
for (const origin of [null, "من الرياض", "لدبي"]) {
  assert.deepEqual(findUnsupportedDetails(criteria, words({ origin }), noOrigin, null), ["origin"]);
}

// Spelling variants still count, and details may come from an earlier message
assert.deepEqual(
  findUnsupportedDetails(
    criteria, words({ origin: "من الرياض", departureDate: "بكره" }), ["من الرياض", ...noOrigin], null
  ),
  []
);

// A return date needs the traveler to have asked for a return
const roundTrip = { ...criteria, returnDate: "2026-12-27" };
const stated = ["Riyadh to Dubai tomorrow", "and back on Sunday"];
const english = { origin: "riyadh", destination: "Dubai", departureDate: "tomorrow" };
assert.deepEqual(
  findUnsupportedDetails(roundTrip, words(english), stated.slice(0, 1), null), ["returnTrip"]
);
assert.deepEqual(
  findUnsupportedDetails(roundTrip, words({ ...english, returnTrip: "back on Sunday" }), stated, null), []
);

// "Make it Friday" can reuse the previous route, but not a different one
const followUp = words({ destination: null, departureDate: "الجمعة" });
assert.deepEqual(findUnsupportedDetails(criteria, followUp, ["خلها الجمعة"], criteria), []);
assert.deepEqual(
  findUnsupportedDetails(criteria, followUp, ["خلها الجمعة"], { ...criteria, originIata: "DOH" }),
  ["origin", "destination"]
);

console.log("All traveler evidence tests passed.");
