// src/services/travelerEvidence.ts
import { normalizeArabic } from "./arabicDialect.js";
import type { SearchCriteria } from "../types.js";

/**
 * The traveler's exact words behind each search detail, as quoted by the model.
 */
export interface TravelerWords {
  origin: string | null;
  destination: string | null;
  departureDate: string | null;
  returnTrip: string | null;
}

function normalize(text: string): string {
  return normalizeArabic(text).toLowerCase().replace(/\s+/g, " ").trim();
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
  previous: SearchCriteria | null
): Array<keyof TravelerWords> {
  const said = userMessages.map(normalize);
  const isQuoted = (quote: string | null) => {
    const wanted = normalize(quote ?? "");
    return wanted !== "" && said.some((message) => message.includes(wanted));
  };
  const sameRoute =
    previous?.originIata === criteria.originIata &&
    previous?.destinationIata === criteria.destinationIata;

  const unsupported: Array<keyof TravelerWords> = [];
  if (!sameRoute) {
    const originIsDestination =
      normalize(words.origin ?? "") === normalize(words.destination ?? "");
    if (!isQuoted(words.origin) || originIsDestination) unsupported.push("origin");
    if (!isQuoted(words.destination)) unsupported.push("destination");
  }
  if (
    !isQuoted(words.departureDate) &&
    !(sameRoute && previous?.departureDate === criteria.departureDate)
  ) {
    unsupported.push("departureDate");
  }
  if (
    criteria.returnDate &&
    !isQuoted(words.returnTrip) &&
    !(sameRoute && previous?.returnDate)
  ) {
    unsupported.push("returnTrip");
  }
  return unsupported;
}
