// src/services/travelerEvidence.ts
import { normalizeArabic } from "./arabicDialect.js";
import type { TripDetail } from "./chatMessages.js";
import type { SearchCriteria } from "../types.js";

/**
 * The traveler's exact words behind each search detail, as quoted by the model.
 */
export interface TravelerWords {
  origin: string | null;
  destination: string | null;
  departureDate: string | null;
  returnTrip: string | null;
  returnDate: string | null;
  checkedBags: string | null;
  preferredTime: string | null;
}

function normalize(text: string): string {
  return normalizeArabic(text).toLowerCase().replace(/\s+/g, " ").trim();
}

// Words of a booking request that say nothing about the trip. The model sometimes quotes one
// of these ("ابي") as the departure city when none was given.
const REQUEST_WORDS = new Set(
  normalize(
    "ابي ابغى ابغي ابا ودي بدي عايز عايزه عاوز عاوزه محتاج محتاجه اريد احجز احجزلي حجز شوفلي دورلي لي طالع مسافر اسافر اروح رحلة رحله رحلات طيارة طيران تذكرة سفر من الى إلى على في يوم مع لو سمحت مرحبا السلام عليكم هلا اهلا " +
      "i i'm im we want need would like to from a an the my me please book booking find get go going fly flying travel flight flights ticket trip hi hello hey on in with for"
  ).split(" ")
);

/** The words of a quote that could name a trip detail. */
function meaningfulWords(quote: string | null): string[] {
  return normalize(quote ?? "")
    .split(/[\s,،.!?؟]+/)
    .filter((word) => word !== "" && !REQUEST_WORDS.has(word));
}

function isQuoted(quote: string | null, userMessages: string[]): boolean {
  const wanted = normalize(quote ?? "");
  return (
    meaningfulWords(quote).length > 0 &&
    userMessages.some((message) => normalize(message).includes(wanted))
  );
}

// Asking to come back is not the same as saying when
const RETURN_WORDS = new Set(
  normalize(
    "return returning back come round trip roundtrip two way date and then ذهاب وعودة عودة العودة إياب واياب رايح جاي راد روحة وردة رجعة الرجعة ارجع وارجع راجع تاريخ و"
  ).split(" ")
);

/** True if the traveler said when they come back, e.g. "Sunday", "1 February" or "for a week". */
function saidReturnDate(words: TravelerWords, userMessages: string[]): boolean {
  const { returnDate, departureDate } = words;
  // One quote may hold both dates ("25 to 30 January"), but not the departure date alone
  const isDepartureOnly =
    normalize(returnDate ?? "") === normalize(departureDate ?? "") &&
    (returnDate?.match(/\p{Nd}+/gu)?.length ?? 0) < 2;
  return (
    isQuoted(returnDate, userMessages) &&
    !isDepartureOnly &&
    meaningfulWords(returnDate).some((word) => !RETURN_WORDS.has(word))
  );
}

/** True if both quotes name the same place, e.g. "دبي" or "ابي رحلة لدبي" and "لدبي". */
function isSamePlace(origin: string | null, destination: string | null): boolean {
  const from = meaningfulWords(origin).join(" ");
  const to = meaningfulWords(destination).join(" ");
  return from === to || `ل${from}` === to || from.replace(/^ال/, "لل") === to;
}

/**
 * Lists the trip details to ask for before the first search. Bags and time have defaults, so
 * they are asked for only once.
 */
export function findMissingTripDetails(
  words: TravelerWords,
  returnDateMissing: boolean,
  userMessages: string[],
  alreadyAsked: readonly TripDetail[]
): TripDetail[] {
  // Trips are one-way unless the traveler's own words ask for a return
  const { returnTrip, returnDate: _returnDate, ...otherWords } = words;
  const askedForReturn =
    isQuoted(returnTrip, userMessages) &&
    !Object.values(otherWords).some((quote) => normalize(quote ?? "") === normalize(returnTrip ?? ""));
  const missing: TripDetail[] = [];
  if (
    !isQuoted(words.origin, userMessages) ||
    isSamePlace(words.origin, words.destination)
  ) {
    missing.push("origin");
  }
  if (!isQuoted(words.destination, userMessages)) missing.push("destination");
  if (!isQuoted(words.departureDate, userMessages)) missing.push("departureDate");
  else if (returnDateMissing && askedForReturn) missing.push("returnDate");
  for (const detail of ["checkedBags", "preferredTime"] as const) {
    if (!isQuoted(words[detail], userMessages) && !alreadyAsked.includes(detail)) {
      missing.push(detail);
    }
  }
  return missing;
}

/**
 * Lists the details the traveler never gave, so the model cannot search on a guess. A quote
 * counts only if it appears in the traveler's messages. Follow-ups on the previous route
 * ("make it Friday") may reuse that search's details.
 */
export function findUnsupportedDetails(
  criteria: SearchCriteria,
  words: TravelerWords,
  userMessages: string[],
  previous: SearchCriteria | null,
  alreadyAsked: readonly TripDetail[] = []
): Array<keyof TravelerWords> {
  const wasSaid = (quote: string | null) => isQuoted(quote, userMessages);
  const sameRoute =
    previous?.originIata === criteria.originIata &&
    previous?.destinationIata === criteria.destinationIata;

  const unsupported: Array<keyof TravelerWords> = [];
  if (!sameRoute) {
    if (!wasSaid(words.origin) || isSamePlace(words.origin, words.destination)) {
      unsupported.push("origin");
    }
    if (!wasSaid(words.destination)) unsupported.push("destination");
  }
  if (
    !wasSaid(words.departureDate) &&
    !(sameRoute && previous?.departureDate === criteria.departureDate)
  ) {
    unsupported.push("departureDate");
  }
  if (
    criteria.returnDate &&
    !wasSaid(words.returnTrip) &&
    !(sameRoute && previous?.returnDate)
  ) {
    unsupported.push("returnTrip");
  } else if (
    criteria.returnDate &&
    !saidReturnDate(words, userMessages) &&
    !(sameRoute && previous?.returnDate === criteria.returnDate)
  ) {
    unsupported.push("returnDate");
  }
  for (const detail of ["checkedBags", "preferredTime"] as const) {
    if (!sameRoute && !wasSaid(words[detail]) && !alreadyAsked.includes(detail)) {
      unsupported.push(detail);
    }
  }
  return unsupported;
}
