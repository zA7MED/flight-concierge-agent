// src/scripts/testTrueCostRanker.ts
import assert from "node:assert/strict";
import {
  parseIsoDurationToMinutes,
  rankOffersByTrueCost,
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
            metadata: { type: "checked" },
          },
        ]
      : [],
    slices: [
      {
        duration: overrides.sliceDuration ?? "PT7H00M",
        segments: overrides.segments.map((seg) => ({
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
            },
          ],
        })),
      },
    ],
  } as unknown as RankableOffer;
}

function runUnitTests() {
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
  assert.equal(ranked[0].trueCost.totalTrueCost, 225);
  assert.equal(ranked[0].trueCost.conciergeFee, 5);
  assert.equal(ranked[0].fareRules.refundable, true);
  assert.equal(ranked[0].fareRules.changeable, true);

  assert.equal(ranked[1].offerId, "off_service_bag");
  assert.equal(ranked[1].rank, 2);
  assert.equal(ranked[1].trueCost.mandatoryBagFee, 25);
  assert.equal(ranked[1].trueCost.totalTrueCost, 240);

  // 3. Business class gets $0 concierge fee, and nonStopOnly excludes connecting flights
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
  assert.equal(businessNonStop[0].trueCost.conciergeFee, 0);
  assert.equal(businessNonStop[0].trueCost.totalTrueCost, 220);

  console.log("All TrueCostRanker deterministic unit tests passed (6/6 assertions groups).");
}

runUnitTests();
