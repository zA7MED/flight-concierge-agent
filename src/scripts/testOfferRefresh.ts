// src/scripts/testOfferRefresh.ts
import assert from "node:assert/strict";
import { resolveSelectedFlight, type OfferSource } from "../services/offerRefresh.js";
import { rankOffersByTrueCost, type RankableOffer } from "../services/trueCostRanker.js";
import type { SearchCriteria } from "../types.js";

const NOW_MS = Date.now();
const minutesFromNow = (minutes: number) =>
  new Date(NOW_MS + minutes * 60_000).toISOString();

const criteria: SearchCriteria = {
  originIata: "DXB",
  destinationIata: "LHR",
  departureDate: "2027-01-08",
  cabinClass: "economy",
  checkedBags: 1,
};

function makeOffer(
  id: string,
  amount: string,
  options: { flight?: string; expiresInMinutes?: number; bags?: number; refundable?: boolean } = {}
): RankableOffer {
  const { flight = "1516", expiresInMinutes = 30, bags = 1, refundable = true } = options;
  return {
    id,
    total_amount: amount,
    total_currency: "USD",
    expires_at: minutesFromNow(expiresInMinutes),
    partial: false,
    owner: { iata_code: "BA", name: "British Airways" },
    conditions: { refund_before_departure: { allowed: refundable }, change_before_departure: null },
    slices: [
      {
        duration: "PT7H",
        segments: [
          {
            id: "seg_1",
            origin: { iata_code: "DXB" },
            destination: { iata_code: "LHR" },
            departing_at: "2027-01-08T08:00:00",
            arriving_at: "2027-01-08T12:00:00",
            marketing_carrier: { iata_code: "BA" },
            marketing_carrier_flight_number: flight,
            passengers: [{ baggages: [{ type: "checked", quantity: bags }] }],
          },
        ],
      },
    ],
  } as unknown as RankableOffer;
}

const [selected] = rankOffersByTrueCost([makeOffer("off_old", "200.00")], criteria, NOW_MS);
const nearlyExpired = { ...selected, offerExpiresAt: minutesFromNow(2) };
const notFound = Object.assign(new Error(""), { meta: { status: 404 } });

function makeSource(
  fetched: RankableOffer | Error,
  searched: RankableOffer[] = []
): OfferSource & { searches: number } {
  const source = {
    searches: 0,
    fetchOffer: async () => {
      if (fetched instanceof Error) throw fetched;
      return fetched;
    },
    searchOffers: async () => {
      source.searches++;
      return searched;
    },
  };
  return source;
}

async function main() {
  // Still valid at the same price: no new search
  const valid = makeSource(makeOffer("off_old", "200.00"));
  const kept = await resolveSelectedFlight(selected, criteria, valid, NOW_MS);
  assert.ok(kept.status === "confirmed" && !kept.refreshed);
  assert.equal(valid.searches, 0);

  // The airline changed the price of a live offer
  const repriced = await resolveSelectedFlight(
    selected, criteria, makeSource(makeOffer("off_old", "230.00")), NOW_MS
  );
  assert.ok(repriced.status === "price_changed");
  assert.deepEqual([repriced.previousTotal, repriced.flight.trueCost.totalTrueCost], [205, 235]);

  // Expired: same flight at the same price is swapped in, never a cheaper different flight
  const replacement = [
    makeOffer("off_other", "90.00", { flight: "999" }),
    makeOffer("off_new", "200.00"),
  ];
  for (const flight of [selected, nearlyExpired]) {
    const result = await resolveSelectedFlight(
      flight, criteria, makeSource(notFound, replacement), NOW_MS
    );
    assert.ok(result.status === "confirmed" && result.refreshed);
    assert.equal(result.flight.offerId, "off_new");
  }

  // Expired, and only worse terms remain for that flight: not treated as the same option
  const worse = await resolveSelectedFlight(
    selected, criteria,
    makeSource(notFound, [
      makeOffer("off_no_refund", "150.00", { refundable: false }),
      makeOffer("off_no_bag", "150.00", { bags: 0 }),
    ]),
    NOW_MS
  );
  assert.ok(worse.status === "unavailable");
  assert.equal(worse.alternatives.length, 2);

  // Expired with a higher price needs the traveler's approval
  const pricier = await resolveSelectedFlight(
    selected, criteria, makeSource(notFound, [makeOffer("off_new", "260.00")]), NOW_MS
  );
  assert.equal(pricier.status, "price_changed");

  // A network failure is an error, not an expired offer
  await assert.rejects(
    resolveSelectedFlight(selected, criteria, makeSource(new Error("fetch failed")), NOW_MS),
    /fetch failed/
  );

  console.log("All offer refresh tests passed.");
}

main().catch((err) => {
  console.error("Offer refresh test failed:", err);
  process.exit(1);
});
