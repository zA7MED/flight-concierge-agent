// src/scripts/testReplyCheck.ts
import assert from "node:assert/strict";
import { formatFlightOptions } from "../services/chatMessages.js";
import { findWrongTimes } from "../services/replyCheck.js";
import type { RankedFlight } from "../types.js";

const flight = {
  rank: 1,
  airlineName: "Duffel Airways",
  flightNumber: "ZZ9477",
  originIata: "DXB",
  destinationIata: "LHR",
  departureTime: "2027-01-08T05:25:00",
  arrivalTime: "2027-01-08T20:07:00",
  durationMinutes: 474,
  returnFlight: {
    flightNumber: "ZZ9478",
    originIata: "LHR",
    destinationIata: "DXB",
    departureTime: "2027-01-15T00:10:00",
    arrivalTime: "2027-01-15T10:50:00",
    durationMinutes: 420,
    stops: 0,
  },
  stops: 1,
  checkedBagsIncluded: 0,
  fareRules: { refundable: false, changeable: false, changePenaltySummary: "Changes not permitted" },
  trueCost: {
    baseFare: 178.64,
    mandatoryBagFee: 35,
    conciergeFee: 5,
    totalTrueCost: 218.64,
    currency: "USD",
    bagFeeEstimated: true,
  },
} as unknown as RankedFlight;

const wrong = (reply: string, userMessages: string[] = []) =>
  findWrongTimes(reply, [flight], userMessages);

// The miscopied reply that prompted this check
assert.deepEqual(wrong("DXB 06:25 → LHR 20:07"), ["6:25"]);

assert.deepEqual(wrong("2027-01-08T05:25:00 → 20:07, back 00:10 - 10:50"), []);
assert.deepEqual(wrong("5:25 AM - 8:07 PM, back 12:10 AM"), []);
assert.deepEqual(wrong("الإقلاع ٠٥:٢٥ والوصول ٠٨:٠٧ مساءً (المدة 7:54)"), []);
assert.deepEqual(wrong("Nothing leaves after 14:00", ["after 14:00 please"]), []);
assert.deepEqual(wrong("Where are you flying from?"), []);

for (const voice of ["en", "ar", "gulf", "egyptian"] as const) {
  const options = formatFlightOptions([flight], 1, voice);
  assert.deepEqual(wrong(options), []);
  for (const fact of ["Duffel Airways", "05:25", "00:10", "218.64 USD"]) {
    assert.ok(options.includes(fact), `${voice}: ${fact}`);
  }
}

console.log("All reply check tests passed.");
