// src/scripts/testTravelerEvidence.ts
import assert from "node:assert/strict";
import {
  findMissingTripDetails,
  findUnsupportedDetails,
  type TravelerWords,
} from "../services/travelerEvidence.js";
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
  returnDate: null,
  checkedBags: "شنطة",
  preferredTime: "الصبح",
  ...overrides,
});
const noOrigin = ["ابي رحلة لدبي بكرة الصبح مع شنطة"];

// A guessed origin is rejected whether it is left out, invented, copied from the destination,
// or backed by words that name no place
for (const origin of [null, "من الرياض", "لدبي", "دبي", "ابي", "ابي رحلة", "ابي رحلة لدبي"]) {
  assert.deepEqual(findUnsupportedDetails(criteria, words({ origin }), noOrigin, null), ["origin"]);
  assert.deepEqual(findMissingTripDetails(words({ origin }), false, noOrigin, []), ["origin"]);
}
for (const origin of ["I want", "flight", "Dubai", "I want a flight to Dubai"]) {
  assert.deepEqual(
    findMissingTripDetails(
      words({ origin, destination: "to Dubai", departureDate: "tomorrow", checkedBags: "a bag", preferredTime: "any time" }),
      false,
      ["I want a flight to Dubai tomorrow with a bag, any time"],
      []
    ),
    ["origin"]
  );
}
// Real places still count when quoted with the words around them
for (const [origin, destination, message] of [
  ["من دبي", "للندن", "من دبي للندن بكرة الصبح مع شنطة"],
  ["دبي", "للرياض", "ابي اروح من دبي للرياض بكرة الصبح مع شنطة"],
  ["I want to fly from Riyadh", "Riyadh to Dubai", "I want to fly from Riyadh to Dubai بكرة الصبح شنطة"],
]) {
  assert.deepEqual(findMissingTripDetails(words({ origin, destination }), false, [message], []), []);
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
const english = {
  origin: "riyadh",
  destination: "Dubai",
  departureDate: "tomorrow",
  checkedBags: "tomorrow",
  preferredTime: "tomorrow",
};
assert.deepEqual(
  findUnsupportedDetails(roundTrip, words(english), stated.slice(0, 1), null), ["returnTrip"]
);
assert.deepEqual(
  findUnsupportedDetails(roundTrip, words({ ...english, returnTrip: "back on Sunday", returnDate: "Sunday" }), stated, null), []
);
// Wanting to come back does not give a date, and neither does the departure date
for (const returnDate of [null, "come back", "tomorrow", "19 February"]) {
  assert.deepEqual(
    findUnsupportedDetails(
      roundTrip, words({ ...english, returnTrip: "come back", returnDate }), ["Riyadh to Dubai tomorrow and come back"], null
    ),
    ["returnDate"]
  );
}
const both = { ...english, departureDate: "25 to 30 January", checkedBags: "a bag", preferredTime: "any time" };
assert.deepEqual(
  findUnsupportedDetails(
    roundTrip,
    words({ ...both, returnTrip: "round trip", returnDate: "25 to 30 January" }),
    ["Riyadh to Dubai round trip 25 to 30 January, a bag, any time"],
    null
  ),
  []
);

// "Make it Friday" can reuse the previous route, but not a different one
const followUp = words({ destination: null, departureDate: "الجمعة" });
assert.deepEqual(findUnsupportedDetails(criteria, followUp, ["خلها الجمعة"], criteria), []);
assert.deepEqual(
  findUnsupportedDetails(criteria, followUp, ["خلها الجمعة"], { ...criteria, originIata: "DOH" }),
  ["origin", "destination", "checkedBags", "preferredTime"]
);

// Bags and flight time must be asked once before searching, then the defaults are used
const noBags = words({ origin: "من الرياض", checkedBags: null, preferredTime: null });
const route = ["من الرياض لدبي بكرة"];
assert.deepEqual(findUnsupportedDetails(criteria, noBags, route, null), [
  "checkedBags",
  "preferredTime",
]);
assert.deepEqual(
  findUnsupportedDetails(criteria, noBags, route, null, ["checkedBags", "preferredTime"]), []
);

// Everything missing is asked for together
const nothing = words({ destination: null, departureDate: null, checkedBags: null, preferredTime: null });
assert.deepEqual(findMissingTripDetails(nothing, false, ["hello"], []), [
  "origin", "destination", "departureDate", "checkedBags", "preferredTime",
]);
assert.deepEqual(findMissingTripDetails(nothing, false, ["hello"], ["checkedBags", "preferredTime"]), [
  "origin", "destination", "departureDate",
]);
// A wish is not a place or a date
for (const [message, destination, departureDate, missing] of [
  ["somewhere warm next week, cheap", "somewhere warm", "next week", ["destination", "departureDate"]],
  ["عايز اروح مكان دافي الاسبوع الجاي", "مكان دافي", "الاسبوع الجاي", ["destination", "departureDate"]],
  ["to Cape Town next Sunday", "to Cape Town", "next Sunday", []],
  ["لدبي نهاية الاسبوع يوم الخميس", "لدبي", "يوم الخميس", []],
  ["to Hot Springs, end of January, the 30th", "to Hot Springs", "the 30th", []],
] as const) {
  const wish = words({ destination, departureDate });
  const messages = [message, "from Riyadh من الرياض"];
  const onlyThese = (found: string[]) => found.filter((d) => d === "destination" || d === "departureDate");
  assert.deepEqual(onlyThese(findMissingTripDetails(wish, false, messages, [])), missing, message);
  assert.deepEqual(onlyThese(findUnsupportedDetails(criteria, wish, messages, null)), missing, message);
}
// The model may quote the whole request for details the traveler never gave
{
  const message = "Business class from Riyadh to Istanbul on 12 January 2027 with 2 checked bags please";
  const filled = words({
    origin: "from Riyadh", destination: "to Istanbul", departureDate: "12 January 2027",
    checkedBags: "2 checked bags", returnTrip: message, returnDate: message, preferredTime: message,
  });
  assert.deepEqual(findUnsupportedDetails(roundTrip, filled, [message], null), ["returnTrip", "preferredTime"]);
  assert.deepEqual(findMissingTripDetails(filled, true, [message], []), ["preferredTime"]);
  const complete = "Riyadh to Istanbul tomorrow morning for a week, 1 bag";
  const all = words({
    origin: complete, destination: "Istanbul", departureDate: "tomorrow",
    checkedBags: "1 bag", returnTrip: complete, returnDate: "for a week", preferredTime: complete,
  });
  assert.deepEqual(findUnsupportedDetails(roundTrip, all, [complete], null), []);
}

// The return date is asked for only if the traveler's own words ask for a return
const withReturn = { ...noBags, returnTrip: "ذهاب وعودة" };
assert.deepEqual(
  findMissingTripDetails(withReturn, true, ["من الرياض لدبي بكرة ذهاب وعودة"], ["checkedBags"]),
  ["returnDate", "preferredTime"]
);
for (const returnTrip of [null, "null", "ذهاب وعودة", "بكرة"]) {
  assert.deepEqual(
    findMissingTripDetails({ ...noBags, returnTrip }, true, route, ["checkedBags", "preferredTime"]),
    []
  );
}

console.log("All traveler evidence tests passed.");
