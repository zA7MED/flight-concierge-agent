// src/scripts/testTrueCostRanker.ts
import assert from "node:assert/strict";
import {
  getServiceFee,
  parseIsoDurationToMinutes,
  rankOffersByTrueCost,
  rankOffersWithLiveBagFees,
  type RankableOffer,
} from "../services/trueCostRanker.js";
import type { SearchCriteria } from "../types.js";

const NOW_MS = Date.parse("2026-12-06T12:00:00Z");

function makeMockOffer(overrides: {
  id: string;
  totalAmount: string;
  currency?: string;
  expiresAt?: string;
  partial?: boolean;
  includedBags?: number;
  extraBagServiceAmount?: string;
  cabin?: { class: string; seat?: string; wifi?: string };
  refundable?: boolean;
  changeable?: boolean;
  changePenaltyAmount?: string | null;
  segments: Array<{
    origin: string;
    destination: string;
    departingAt: string;
    arrivingAt: string;
    carrierIata?: string;
    flightNum?: string;
  }>;
  sliceDuration?: string;
}): RankableOffer {
  const includedBags = overrides.includedBags ?? 0;

  return {
    id: overrides.id,
    total_amount: overrides.totalAmount,
    total_currency: overrides.currency ?? "USD",
    expires_at: overrides.expiresAt ?? "2026-12-06T13:00:00Z",
    partial: overrides.partial ?? false,
    owner: {
      iata_code: overrides.segments[0]?.carrierIata ?? "EK",
      name: "Test Airlines",
    },
    conditions: {
      refund_before_departure: { allowed: overrides.refundable ?? false },
      change_before_departure: {
        allowed: overrides.changeable ?? false,
        penalty_amount: overrides.changePenaltyAmount ?? null,
        penalty_currency: overrides.currency ?? "USD",
      },
    },
    available_services: overrides.extraBagServiceAmount
      ? [
          {
            type: "baggage",
            total_amount: overrides.extraBagServiceAmount,
            maximum_quantity: 1,
            segment_ids: overrides.segments.map((_, i) => `seg_${i}`),
            metadata: { type: "checked" },
          },
        ]
      : [],
    slices: [
      {
        duration: overrides.sliceDuration ?? "PT7H00M",
        segments: overrides.segments.map((seg, i) => ({
          id: `seg_${i}`,
          origin: { iata_code: seg.origin },
          destination: { iata_code: seg.destination },
          departing_at: seg.departingAt,
          arriving_at: seg.arrivingAt,
          marketing_carrier: { iata_code: seg.carrierIata ?? "EK" },
          marketing_carrier_flight_number: seg.flightNum ?? "101",
          passengers: [
            {
              baggages:
                includedBags > 0
                  ? [{ type: "checked", quantity: includedBags }]
                  : [],
              cabin_class: overrides.cabin?.class ?? "economy",
              cabin: {
                amenities: {
                  seat: { type: overrides.cabin?.seat ?? null },
                  wifi: { available: Boolean(overrides.cabin?.wifi), cost: overrides.cabin?.wifi ?? "n/a" },
                },
              },
            },
          ],
        })),
      },
    ],
  } as unknown as RankableOffer;
}

/** Round trip DXB-LHR with no checked bags; each service is [price, segment ids, max quantity]. */
function makeRoundTrip(
  id: string,
  totalAmount: string,
  services?: Array<[string, string[], number]>
): RankableOffer {
  const segments = [
    ["DXB", "LHR", "2026-12-07T08:00:00", "2026-12-07T12:00:00", "101"],
    ["LHR", "DXB", "2026-12-14T14:00:00", "2026-12-15T01:00:00", "102"],
  ].map(([origin, destination, departingAt, arrivingAt, flightNum]) => ({
    origin,
    destination,
    departingAt,
    arrivingAt,
    flightNum,
  }));
  const [outbound, inbound] = segments.map(
    (segment) => makeMockOffer({ id, totalAmount, segments: [segment] }).slices[0]
  );
  outbound.segments[0].id = "seg_out";
  inbound.segments[0].id = "seg_back";

  return {
    ...makeMockOffer({ id, totalAmount, expiresAt: "2099-01-01T00:00:00Z", segments }),
    slices: [outbound, inbound],
    available_services: services?.map(([price, segmentIds, maxQuantity]) => ({
      type: "baggage",
      total_amount: price,
      maximum_quantity: maxQuantity,
      segment_ids: segmentIds,
      metadata: { type: "checked" },
    })),
  } as unknown as RankableOffer;
}

async function runUnitTests() {
  // 1. ISO duration parser
  assert.equal(parseIsoDurationToMinutes("PT7H25M"), 445);
  assert.equal(parseIsoDurationToMinutes("P1DT2H"), 1560);
  assert.equal(parseIsoDurationToMinutes(null), 0);

  // 2. Expired + partial filtering, bag fees (service vs $35 fallback), and layover penalties
  const criteria: SearchCriteria = {
    originIata: "DXB",
    destinationIata: "LHR",
    departureDate: "2026-12-07",
    cabinClass: "economy",
    checkedBags: 1,
    preferredTimeWindow: "morning",
  };

  const expiredOffer = makeMockOffer({
    id: "off_expired",
    totalAmount: "100.00",
    expiresAt: "2026-12-06T11:59:00Z",
    includedBags: 1,
    segments: [
      {
        origin: "DXB",
        destination: "LHR",
        departingAt: "2026-12-07T08:00:00",
        arrivingAt: "2026-12-07T12:00:00",
      },
    ],
  });

  const partialOffer = makeMockOffer({
    id: "off_partial",
    totalAmount: "110.00",
    partial: true,
    includedBags: 1,
    segments: [
      {
        origin: "DXB",
        destination: "LHR",
        departingAt: "2026-12-07T08:00:00",
        arrivingAt: "2026-12-07T12:00:00",
      },
    ],
  });

  // Looks cheap ($200) on headline fare, but 0 bags included (fallback $35) + 1 long layover (4h) + afternoon mismatch
  // TrueCost = 200 + 35 + 5 = 240; penalty = 25 (stop) + 20 (>180m) + 15 (time window) = 60 => rankScore 300
  const hiddenFeeConnecting = makeMockOffer({
    id: "off_hidden_fee",
    totalAmount: "200.00",
    includedBags: 0,
    segments: [
      {
        origin: "DXB",
        destination: "IST",
        departingAt: "2026-12-07T14:00:00",
        arrivingAt: "2026-12-07T18:00:00",
      },
      {
        origin: "IST",
        destination: "LHR",
        departingAt: "2026-12-07T22:00:00",
        arrivingAt: "2026-12-08T01:00:00",
      },
    ],
  });

  // Slightly higher base fare ($220) with 1 bag included, direct morning flight
  // TrueCost = 220 + 0 + 5 = 225; penalty = 0 => rankScore 225 (must beat hidden-fee offer!)
  const directBagIncluded = makeMockOffer({
    id: "off_direct_bag",
    totalAmount: "220.00",
    includedBags: 1,
    refundable: true,
    changeable: true,
    changePenaltyAmount: "40.00",
    segments: [
      {
        origin: "DXB",
        destination: "LHR",
        departingAt: "2026-12-07T09:15:00",
        arrivingAt: "2026-12-07T13:45:00",
      },
    ],
  });

  // Extra bag priced via available_services ($25) instead of $35 fallback
  // TrueCost = 210 + 25 + 5 = 240; penalty = 0 => rankScore 240 (Rank 2)
  const serviceBagDirect = makeMockOffer({
    id: "off_service_bag",
    totalAmount: "210.00",
    includedBags: 0,
    extraBagServiceAmount: "25.00",
    segments: [
      {
        origin: "DXB",
        destination: "LHR",
        departingAt: "2026-12-07T10:00:00",
        arrivingAt: "2026-12-07T14:30:00",
      },
    ],
  });

  const ranked = rankOffersByTrueCost(
    [
      expiredOffer,
      partialOffer,
      hiddenFeeConnecting,
      directBagIncluded,
      serviceBagDirect,
    ],
    criteria,
    NOW_MS
  );

  assert.equal(ranked.length, 2, "Should return Top 2 offers");
  assert.equal(ranked[0].offerId, "off_direct_bag");
  assert.equal(ranked[0].rank, 1);
  assert.equal(ranked[0].trueCost.totalTrueCost, 227);
  assert.equal(ranked[0].trueCost.conciergeFee, 7);
  assert.equal(ranked[0].fareRules.refundable, true);
  assert.equal(ranked[0].fareRules.changeable, true);

  assert.equal(ranked[1].offerId, "off_service_bag");
  assert.equal(ranked[1].rank, 2);
  assert.equal(ranked[1].trueCost.mandatoryBagFee, 25);
  assert.equal(ranked[1].trueCost.totalTrueCost, 247);

  // 3. nonStopOnly excludes connecting flights. An economy seat pays the economy fee, even
  // when it was found by a business class search
  const businessNonStop = rankOffersByTrueCost(
    [hiddenFeeConnecting, directBagIncluded],
    {
      ...criteria,
      cabinClass: "business",
      nonStopOnly: true,
    },
    NOW_MS
  );

  assert.equal(businessNonStop.length, 1);
  assert.equal(businessNonStop[0].offerId, "off_direct_bag");
  assert.equal(businessNonStop[0].trueCost.conciergeFee, 7);
  assert.equal(businessNonStop[0].trueCost.totalTrueCost, 227);

  // 4. Bag fees cover both directions of a round trip, and our fee grows with each bag bought
  const out = ["seg_out"];
  const back = ["seg_back"];
  const both = [...out, ...back];
  const bagFee = (
    services: Array<[string, string[], number]> | undefined,
    checkedBags = 1
  ) => {
    const [flight] = rankOffersByTrueCost(
      [makeRoundTrip("off_rt", "400.00", services)],
      { ...criteria, checkedBags },
      NOW_MS
    );
    const { mandatoryBagFee, bagFeeEstimated, conciergeFee } = flight.trueCost;
    return [mandatoryBagFee, bagFeeEstimated, conciergeFee];
  };

  assert.deepEqual(bagFee([["20", out, 1], ["30", back, 1]]), [50, false, 18]);
  assert.deepEqual(bagFee([["45", both, 1]]), [45, false, 13], "whole-trip bag bought once");
  assert.deepEqual(bagFee([["20", out, 1], ["30", back, 1], ["45", both, 1]]), [45, false, 13]);
  assert.deepEqual(bagFee([["20", back, 1]]), [55, true, 18], "outbound bag has no price");
  assert.deepEqual(bagFee([["20", out, 1], ["30", back, 1]], 2), [120, true, 28], "max quantity");
  assert.deepEqual(bagFee(undefined), [70, true, 18]);
  assert.deepEqual(bagFee([], 0), [0, false, 8]);

  // 5. Round trips expose the return flight and keep outbound figures separate
  const [roundTrip] = rankOffersByTrueCost(
    [makeRoundTrip("off_rt", "400.00")],
    criteria,
    NOW_MS
  );
  assert.equal(roundTrip.flightNumber, "EK101");
  assert.equal(roundTrip.durationMinutes, 420);
  assert.deepEqual(roundTrip.returnFlight, {
    flightNumber: "EK102",
    originIata: "LHR",
    destinationIata: "DXB",
    departureTime: "2026-12-14T14:00:00",
    arrivalTime: "2026-12-15T01:00:00",
    durationMinutes: 420,
    stops: 0,
  });
  assert.equal(ranked[0].returnFlight, undefined);

  const impossible = makeRoundTrip("off_impossible", "100.00");
  impossible.slices[1].segments[0].departing_at = "2026-12-07T11:00:00";
  assert.deepEqual(
    rankOffersByTrueCost([impossible], criteria, NOW_MS),
    [],
    "A return that leaves before the outbound lands is dropped"
  );

  // 6. Live bag prices replace the estimate and can change the winner; failed lookups keep it
  const livePrices: Record<string, Array<[string, string[], number]>> = {
    off_a: [["90", both, 1]],
    off_b: [["10", both, 1]],
  };
  const live = await rankOffersWithLiveBagFees(
    [
      makeRoundTrip("off_a", "400.00"),
      makeRoundTrip("off_b", "420.00"),
      makeRoundTrip("off_c", "900.00"),
    ],
    criteria,
    async (id) => {
      if (!livePrices[id]) throw new Error("offer unavailable");
      return makeRoundTrip(id, id === "off_a" ? "400.00" : "420.00", livePrices[id]);
    }
  );
  assert.deepEqual(
    live.map((f) => [f.offerId, f.trueCost.totalTrueCost, f.trueCost.bagFeeEstimated]),
    [["off_b", 444, false], ["off_a", 503, false]]
  );
  const [unavailable] = await rankOffersWithLiveBagFees(
    [makeRoundTrip("off_c", "900.00")],
    criteria,
    async () => {
      throw new Error("offer unavailable");
    }
  );
  assert.deepEqual(
    [unavailable.trueCost.mandatoryBagFee, unavailable.trueCost.bagFeeEstimated],
    [70, true]
  );

  // 7. Our USD fees are converted to the offer's currency, and ranking compares like with like
  const direct = hiddenFeeConnecting.slices[0].segments.slice(0, 1).map((seg) => ({
    origin: "DXB",
    destination: "LHR",
    departingAt: seg.departing_at,
    arrivingAt: seg.arriving_at,
  }));
  // Just after midnight is the night before, not the evening of that day
  for (const [hour, outside] of [["00", true], ["04", true], ["17", true], ["18", false], ["23", false]] as const) {
    const [flight] = rankOffersByTrueCost(
      [makeMockOffer({ id: "off_time", totalAmount: "300.00", segments: direct.map((s) => ({ ...s, departingAt: s.departingAt.replace(/T\d\d/, `T${hour}`) })) })],
      { ...criteria, preferredTimeWindow: "evening" },
      NOW_MS
    );
    assert.equal(flight.outsidePreferredTime, outside, hour);
  }
  const anyTime: SearchCriteria = { ...criteria, preferredTimeWindow: "any" };
  const mixed = rankOffersByTrueCost(
    [
      makeMockOffer({ id: "off_usd", totalAmount: "300.00", segments: direct }),
      makeMockOffer({ id: "off_aed", totalAmount: "800.00", currency: "AED", segments: direct }),
      makeMockOffer({ id: "off_unknown", totalAmount: "1.00", currency: "XXX", segments: direct }),
    ],
    anyTime,
    NOW_MS
  );
  assert.deepEqual(
    mixed.map((f) => [f.offerId, f.trueCost.mandatoryBagFee, f.trueCost.conciergeFee, f.trueCost.totalTrueCost]),
    [["off_aed", 128.54, 44.07, 972.61], ["off_usd", 35, 12, 347]]
  );

  // 8. Flights outside the requested time of day are flagged; no request means no flag
  const flagged = rankOffersByTrueCost([hiddenFeeConnecting, directBagIncluded], criteria, NOW_MS);
  assert.deepEqual(
    flagged.map((f) => [f.offerId, f.outsidePreferredTime]),
    [["off_direct_bag", false], ["off_hidden_fee", true]]
  );
  assert.equal(mixed[0].outsidePreferredTime, undefined);

  // 9. The service fee follows the ticket price
  assert.deepEqual(
    [80, 100, 150, 200, 200.01, 300, 400, 500, 500.01, 1000, 2000, 2000.01, 3000].map((price) =>
      getServiceFee(price, "USD", 0, false)
    ),
    [5, 5, 6, 6, 7, 7, 8, 9, 18, 18, 30, 40, 60]
  );
  for (let price = 1; price <= 20_000; price++) {
    for (const premium of [false, true]) for (const [paidBags, bagPrice] of [[0, 0], [1, 50], [2, 100]]) {
      const fee = getServiceFee(price, "USD", paidBags, premium);
      const duffelCost = 3 + (price + bagPrice) * 0.01 + paidBags * 2;
      const cardFee = 0.3 + fee * 0.03;
      assert.ok(fee >= duffelCost + cardFee, `$${price} with ${paidBags} bags: the fee covers our costs`);
    }
  }

  // 10. Business and first class pay 3%, from $25 to $199, and 2% above $10,000
  assert.deepEqual(
    [300, 833, 900, 2500, 6633, 7000, 10_000, 10_001, 16_000].map((price) =>
      getServiceFee(price, "USD", 0, true)
    ),
    [25, 25, 27, 75, 198.99, 199, 199, 200.02, 320]
  );
  assert.equal(getServiceFee(2500, "USD", 1, true), 80, "a paid bag still adds $5");
  const makeCabin = (id: string, cabin: { class: string; seat?: string; wifi?: string }) =>
    makeMockOffer({ id, totalAmount: "2500.00", includedBags: 2, segments: direct, cabin });
  const [business] = rankOffersByTrueCost(
    [makeCabin("off_j", { class: "business", seat: "full_flat_pod", wifi: "paid" })],
    { ...criteria, cabinClass: "business" },
    NOW_MS
  );
  assert.equal(business.trueCost.conciergeFee, 75);
  assert.deepEqual(business.comfort, { seat: "lie_flat", wifi: "paid" });
  // Nothing is claimed when the airline says nothing, and economy shows no comfort line
  const [unknownSeat] = rankOffersByTrueCost([makeCabin("off_k", { class: "first" })], criteria, NOW_MS);
  assert.equal(unknownSeat.trueCost.conciergeFee, 75);
  assert.equal(unknownSeat.comfort, undefined);
  const [economy] = rankOffersByTrueCost(
    [makeCabin("off_y", { class: "economy", seat: "standard", wifi: "free" })],
    criteria,
    NOW_MS
  );
  assert.equal(economy.trueCost.conciergeFee, 50);
  assert.equal(economy.comfort, undefined);
  // One economy flight in the trip means the economy fee
  const mixedCabin = makeRoundTrip("off_mix", "2500.00", []);
  mixedCabin.slices[0].segments[0].passengers[0].cabin_class = "business";
  assert.equal(
    rankOffersByTrueCost([mixedCabin], { ...criteria, checkedBags: 0 }, NOW_MS)[0].trueCost.conciergeFee,
    50
  );

  console.log("All TrueCostRanker deterministic unit tests passed.");
}

runUnitTests().catch((err) => {
  console.error("TrueCostRanker test failed:", err);
  process.exit(1);
});
