// src/scripts/testDuffelSearch.ts
import "dotenv/config";
import { searchRawDuffelOffers } from "../config/duffel.js";
import type { SearchCriteria } from "../types.js";

function defaultDepartureDate(daysAhead = 14): string {
  const date = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

async function main() {
  const [, , originArg, destinationArg, dateArg] = process.argv;

  const criteria: SearchCriteria = {
    originIata: (originArg ?? "DXB").toUpperCase(),
    destinationIata: (destinationArg ?? "LHR").toUpperCase(),
    departureDate: dateArg ?? defaultDepartureDate(14),
    cabinClass: "economy",
    checkedBags: 1,
  };

  console.log("Running Day 1 raw Duffel Sandbox search:", criteria);
  const startedAt = Date.now();
  const offerRequest = await searchRawDuffelOffers(criteria);
  const elapsedMs = Date.now() - startedAt;

  const offers = offerRequest.offers ?? [];
  console.log(
    `Received ${offers.length} raw offers in ${elapsedMs}ms (offer_request=${offerRequest.id}).`
  );

  for (const offer of offers.slice(0, 3)) {
    const firstSlice = offer.slices[0];
    const firstSegment = firstSlice?.segments[0];
    const lastSegment = firstSlice?.segments[firstSlice.segments.length - 1];
    console.log({
      offerId: offer.id,
      airline: offer.owner.name,
      totalAmount: `${offer.total_amount} ${offer.total_currency}`,
      route: `${firstSegment?.origin.iata_code ?? "?"} -> ${lastSegment?.destination.iata_code ?? "?"}`,
      departAt: firstSegment?.departing_at,
      stops: Math.max(0, (firstSlice?.segments.length ?? 1) - 1),
      expiresAt: offer.expires_at,
    });
  }
}

main().catch((err) => {
  console.error("Duffel search test failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
