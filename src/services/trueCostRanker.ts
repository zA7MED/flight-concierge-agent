// src/services/trueCostRanker.ts
import type { Offer } from "@duffel/api/types";
import type {
  CabinClass,
  RankedFlight,
  SearchCriteria,
  TrueCostBreakdown,
} from "../types.js";

export type RankableOffer = Omit<Offer, "available_services"> & {
  available_services?: Offer["available_services"];
};

const DEFAULT_CHECKED_BAG_FEE_USD = 35;
const ECONOMY_CONCIERGE_FEE_USD = 5;
const STOP_PENALTY_SCORE = 25;
const LONG_LAYOVER_THRESHOLD_MINS = 180;
const LONG_LAYOVER_EXTRA_PENALTY = 20;
const TIME_WINDOW_MISMATCH_PENALTY = 15;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Parses ISO 8601 duration strings (e.g., "PT7H25M", "P1DT2H") into total minutes.
 */
export function parseIsoDurationToMinutes(isoDuration: string | null): number {
  if (!isoDuration) {
    return 0;
  }
  const match = isoDuration.match(
    /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/
  );
  if (!match) {
    return 0;
  }
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  return days * 24 * 60 + hours * 60 + minutes;
}

/**
 * Returns the minimum number of checked bags included across all segments of the offer.
 */
function getIncludedCheckedBags(offer: RankableOffer): number {
  let minIncluded = Infinity;

  for (const slice of offer.slices) {
    for (const segment of slice.segments) {
      for (const pax of segment.passengers) {
        const checkedQty = (pax.baggages ?? [])
          .filter((b) => b.type === "checked")
          .reduce((sum, b) => sum + b.quantity, 0);
        if (checkedQty < minIncluded) {
          minIncluded = checkedQty;
        }
      }
    }
  }

  return Number.isFinite(minIncluded) ? minIncluded : 0;
}

/**
 * Determines the fee per additional checked bag from Duffel available_services or uses fallback.
 */
function getExtraCheckedBagUnitFee(offer: RankableOffer): number {
  const bagService = offer.available_services?.find(
    (svc) => svc.type === "baggage" && svc.metadata?.type === "checked"
  );
  if (bagService) {
    const parsed = Number(bagService.total_amount);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_CHECKED_BAG_FEE_USD;
}

/**
 * Computes layover durations (minutes between segments) across all slices.
 */
function getLayoverDurationsMinutes(offer: RankableOffer): number[] {
  const layovers: number[] = [];

  for (const slice of offer.slices) {
    for (let i = 0; i < slice.segments.length - 1; i++) {
      const arrivalMs = Date.parse(slice.segments[i].arriving_at);
      const nextDepartMs = Date.parse(slice.segments[i + 1].departing_at);
      if (Number.isFinite(arrivalMs) && Number.isFinite(nextDepartMs)) {
        layovers.push(Math.max(0, Math.round((nextDepartMs - arrivalMs) / 60000)));
      }
    }
  }

  return layovers;
}

/**
 * Checks whether an ISO departure timestamp matches the requested time window.
 */
function matchesPreferredTimeWindow(
  departingAtIso: string,
  window?: SearchCriteria["preferredTimeWindow"]
): boolean {
  if (!window || window === "any") {
    return true;
  }

  const timeMatch = departingAtIso.match(/T(\d{2}):/);
  if (!timeMatch) {
    return true;
  }
  const hour = Number(timeMatch[1]);

  if (window === "morning") return hour >= 5 && hour < 12;
  if (window === "afternoon") return hour >= 12 && hour < 18;
  if (window === "evening") return hour >= 18 || hour < 5;
  return true;
}

function getConciergeFee(cabinClass: CabinClass): number {
  if (cabinClass === "business" || cabinClass === "first") {
    return 0;
  }
  return ECONOMY_CONCIERGE_FEE_USD;
}

function buildFareRulesSummary(offer: RankableOffer): RankedFlight["fareRules"] {
  const refundAllowed = offer.conditions.refund_before_departure?.allowed ?? false;
  const changeCond = offer.conditions.change_before_departure;
  const changeable = changeCond?.allowed ?? false;

  let changePenaltySummary = "Changes not permitted";
  if (changeCond?.allowed) {
    changePenaltySummary = changeCond.penalty_amount
      ? `Changeable (${changeCond.penalty_amount} ${changeCond.penalty_currency ?? offer.total_currency} fee)`
      : "Changeable with no airline fee";
  }

  return {
    refundable: refundAllowed,
    changeable,
    changePenaltySummary,
  };
}

/**
 * Deterministically ranks raw Duffel offers by True Cost + layover/time penalties
 * and returns the Top 2 RankedFlight options (matching RankedFlight.rank: 1 | 2).
 */
export function rankOffersByTrueCost(
  offers: RankableOffer[],
  criteria: SearchCriteria,
  nowMs: number = Date.now()
): RankedFlight[] {
  const validOffers = offers.filter((offer) => {
    if (offer.partial) return false;
    const expiresMs = Date.parse(offer.expires_at);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
    if (offer.slices.length === 0 || offer.slices[0].segments.length === 0) {
      return false;
    }
    if (criteria.nonStopOnly) {
      const stops = offer.slices.reduce(
        (sum, slice) => sum + Math.max(0, slice.segments.length - 1),
        0
      );
      if (stops > 0) return false;
    }
    return true;
  });

  const scored = validOffers.map((offer) => {
    const firstSlice = offer.slices[0];
    const firstSeg = firstSlice.segments[0];
    const lastSeg = firstSlice.segments[firstSlice.segments.length - 1];

    const baseFare = round2(Number(offer.total_amount));
    const checkedBagsIncluded = getIncludedCheckedBags(offer);
    const missingBags = Math.max(0, criteria.checkedBags - checkedBagsIncluded);
    const mandatoryBagFee = round2(missingBags * getExtraCheckedBagUnitFee(offer));

    const stops = offer.slices.reduce(
      (sum, slice) => sum + Math.max(0, slice.segments.length - 1),
      0
    );
    const layovers = getLayoverDurationsMinutes(offer);
    const longLayovers = layovers.filter(
      (mins) => mins > LONG_LAYOVER_THRESHOLD_MINS
    ).length;

    const timeWindowPenalty = matchesPreferredTimeWindow(
      firstSeg.departing_at,
      criteria.preferredTimeWindow
    )
      ? 0
      : TIME_WINDOW_MISMATCH_PENALTY;

    const layoverPenaltyScore = round2(
      stops * STOP_PENALTY_SCORE +
        longLayovers * LONG_LAYOVER_EXTRA_PENALTY +
        timeWindowPenalty
    );

    const conciergeFee = getConciergeFee(criteria.cabinClass);
    const totalTrueCost = round2(baseFare + mandatoryBagFee + conciergeFee);
    const rankScore = round2(totalTrueCost + layoverPenaltyScore);

    const trueCost: TrueCostBreakdown = {
      currency: offer.total_currency,
      baseFare,
      mandatoryBagFee,
      layoverPenaltyScore,
      conciergeFee,
      totalTrueCost,
    };

    const durationMinutes =
      offer.slices.reduce(
        (sum, slice) => sum + parseIsoDurationToMinutes(slice.duration),
        0
      ) ||
      Math.max(
        0,
        Math.round(
          (Date.parse(lastSeg.arriving_at) - Date.parse(firstSeg.departing_at)) /
            60000
        )
      );

    const airlineIata =
      offer.owner.iata_code ?? firstSeg.marketing_carrier.iata_code ?? "";
    const flightNumber = `${firstSeg.marketing_carrier.iata_code ?? airlineIata}${firstSeg.marketing_carrier_flight_number}`;

    return {
      offerId: offer.id,
      offerExpiresAt: offer.expires_at,
      airlineName: offer.owner.name,
      airlineIata,
      flightNumber,
      originIata: firstSeg.origin.iata_code ?? criteria.originIata.toUpperCase(),
      destinationIata:
        lastSeg.destination.iata_code ?? criteria.destinationIata.toUpperCase(),
      departureTime: firstSeg.departing_at,
      arrivalTime: lastSeg.arriving_at,
      durationMinutes,
      stops,
      checkedBagsIncluded,
      fareRules: buildFareRulesSummary(offer),
      trueCost,
      rankScore,
    };
  });

  scored.sort((a, b) => a.rankScore - b.rankScore);

  return scored.slice(0, 2).map((item, idx) => ({
    rank: (idx + 1) as 1 | 2,
    ...item,
  }));
}
