// src/services/trueCostRanker.ts
import type { Offer } from "@duffel/api/types";
import { getUnitsPerUsd } from "../config/currency.js";
import type {
  CabinComfort,
  RankedFlight,
  ReturnFlight,
  SearchCriteria,
  TrueCostBreakdown,
} from "../types.js";

export type RankableOffer = Omit<Offer, "available_services"> & {
  available_services?: Offer["available_services"];
};

const DEFAULT_CHECKED_BAG_FEE_USD = 35;
// Our service fee in USD, by ticket price in USD, for economy and premium economy. Up to $500 it
// only covers what Duffel charges us for the ticket ($3 + 1%) and the card fee on our own charge.
const SERVICE_FEE_TIERS_USD = [
  { upToPrice: 100, fee: 5 },
  { upToPrice: 200, fee: 6 },
  { upToPrice: 300, fee: 7 },
  { upToPrice: 400, fee: 8 },
  { upToPrice: 500, fee: 9 },
  { upToPrice: 1000, fee: 18 },
  { upToPrice: 2000, fee: 30 },
];
const SERVICE_FEE_RATE_ABOVE_TIERS = 0.02;
// Business and first class
const PREMIUM_FEE_RATE = 0.03;
const PREMIUM_FEE_MIN_USD = 25;
const PREMIUM_FEE_MAX_USD = 199;
const PREMIUM_FEE_MAX_APPLIES_UP_TO_USD = 10_000; // Above this, Duffel's 1% needs the 2% rate
const SERVICE_FEE_PER_PAID_BAG_USD = 5;
const STOP_PENALTY_SCORE = 25;
const LONG_LAYOVER_THRESHOLD_MINS = 180;
const LONG_LAYOVER_EXTRA_PENALTY = 20;
const TIME_WINDOW_MISMATCH_PENALTY = 15;
const TOP_RESULTS = 2;
const BAG_PRICING_SHORTLIST = 6;
const BAG_PRICING_MAX_ROUNDS = 2;
const BAG_PRICING_TIMEOUT_MS = 3_000;

type OfferSlice = RankableOffer["slices"][number];
export type BaggageOffer = Pick<RankableOffer, "slices" | "available_services">;
type ScoredFlight = Omit<RankedFlight, "rank">;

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
 * Returns the minimum number of checked bags included across all segments of the given slices.
 */
function getIncludedCheckedBags(slices: OfferSlice[]): number {
  let minIncluded = Infinity;

  for (const slice of slices) {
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

interface CheckedBagService {
  id: string;
  price: number;
  maxQuantity: number;
  segmentIds: string[];
}

function getCheckedBagServices(offer: BaggageOffer): CheckedBagService[] {
  const services: CheckedBagService[] = [];
  for (const svc of offer.available_services ?? []) {
    if (svc.type !== "baggage" || svc.metadata?.type !== "checked") continue;
    const price = Number(svc.total_amount);
    if (!Number.isFinite(price) || price < 0) continue;
    services.push({
      id: svc.id,
      price,
      maxQuantity: svc.maximum_quantity,
      segmentIds: svc.segment_ids,
    });
  }
  return services.sort((a, b) => a.price - b.price);
}

/**
 * Buys the cheapest bags first, respecting each service's maximum quantity.
 */
function quoteBags(
  services: CheckedBagService[],
  bagsNeeded: number
): BagSelection {
  const picked: BagSelection["services"] = [];
  let cost = 0;
  let unpriced = bagsNeeded;
  for (const svc of services) {
    const quantity = Math.min(unpriced, svc.maxQuantity);
    if (quantity <= 0) continue;
    picked.push({ id: svc.id, quantity });
    cost += quantity * svc.price;
    unpriced -= quantity;
  }
  return { services: picked, cost: round2(cost), unpriced };
}

export interface BagSelection {
  services: Array<{ id: string; quantity: number }>; // Duffel services to add to the order
  cost: number;
  unpriced: number; // Bags the airline does not sell online, counted per direction
}

/**
 * Chooses the services that cover the missing checked bags for every direction of the trip.
 * Airlines sell bags per direction or for the whole trip, whichever is cheaper is used.
 */
export function selectCheckedBags(
  offer: BaggageOffer,
  requestedBags: number
): BagSelection {
  const shortSlices = offer.slices
    .map((slice) => ({
      segmentIds: slice.segments.map((seg) => seg.id),
      missing: Math.max(0, requestedBags - getIncludedCheckedBags([slice])),
    }))
    .filter((slice) => slice.missing > 0);

  const perDirection: BagSelection = { services: [], cost: 0, unpriced: 0 };
  if (shortSlices.length === 0) return perDirection;

  const services = getCheckedBagServices(offer);
  for (const { segmentIds, missing } of shortSlices) {
    const quote = quoteBags(
      services.filter(
        (svc) =>
          segmentIds.every((id) => svc.segmentIds.includes(id)) &&
          svc.segmentIds.every((id) => segmentIds.includes(id))
      ),
      missing
    );
    perDirection.services.push(...quote.services);
    perDirection.cost = round2(perDirection.cost + quote.cost);
    perDirection.unpriced += quote.unpriced;
  }

  const allSegmentIds = shortSlices.flatMap((slice) => slice.segmentIds);
  const wholeTrip = quoteBags(
    services.filter((svc) =>
      allSegmentIds.every((id) => svc.segmentIds.includes(id))
    ),
    Math.max(...shortSlices.map((slice) => slice.missing))
  );

  return wholeTrip.unpriced === 0 &&
    (perDirection.unpriced > 0 || wholeTrip.cost < perDirection.cost)
    ? wholeTrip
    : perDirection;
}

/**
 * Prices the missing checked bags. Bags Duffel cannot price use the fallback fee (in the
 * offer's currency) and mark the result as estimated.
 */
function computeBagFee(
  offer: RankableOffer,
  requestedBags: number,
  fallbackBagFee: number
): { fee: number; paidBags: number; estimated: boolean; weightKg?: number } {
  const { services, cost, unpriced } = selectCheckedBags(offer, requestedBags);
  const weights = services.map(({ id }) => {
    const service = offer.available_services?.find((svc) => svc.id === id);
    return service?.type === "baggage" ? service.metadata?.maximum_weight_kg : null;
  });
  const weightKg = Math.min(...weights.map((weight) => weight ?? 0));
  return {
    fee: round2(cost + unpriced * fallbackBagFee),
    paidBags: services.reduce((sum, { quantity }) => sum + quantity, unpriced),
    estimated: unpriced > 0,
    ...(unpriced === 0 && services.length > 0 && weightKg > 0 ? { weightKg } : {}),
  };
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
  // 01:00 on Friday is Thursday night, so it is not "Friday evening"
  if (window === "evening") return hour >= 18;
  return true;
}

/** True when every flight of the trip is in business or first class. */
export function isPremiumCabin(offer: BaggageOffer): boolean {
  const cabins = offer.slices.flatMap((slice) =>
    slice.segments.flatMap((segment) => segment.passengers.map((pax) => pax.cabin_class))
  );
  return cabins.length > 0 && cabins.every((cabin) => cabin === "business" || cabin === "first");
}

function getTicketFeeUsd(priceUsd: number, premiumCabin: boolean): number {
  if (premiumCabin && priceUsd <= PREMIUM_FEE_MAX_APPLIES_UP_TO_USD) {
    return Math.min(PREMIUM_FEE_MAX_USD, Math.max(PREMIUM_FEE_MIN_USD, priceUsd * PREMIUM_FEE_RATE));
  }
  const tier = SERVICE_FEE_TIERS_USD.find(({ upToPrice }) => priceUsd <= upToPrice);
  return tier?.fee ?? priceUsd * SERVICE_FEE_RATE_ABOVE_TIERS;
}

/** Our service fee, in the ticket's currency. A bag bought for the whole trip counts once. */
export function getServiceFee(
  ticketPrice: number,
  currency: string,
  paidBags: number,
  premiumCabin: boolean
): number {
  const unitsPerUsd = getUnitsPerUsd(currency) ?? 1;
  const feeUsd = getTicketFeeUsd(ticketPrice / unitsPerUsd, premiumCabin);
  return round2((feeUsd + paidBags * SERVICE_FEE_PER_PAID_BAG_USD) * unitsPerUsd);
}

/** The airline's fee for a refund, or null when there is none. */
export function getRefundFee(
  condition:
    | { allowed?: boolean; penalty_amount?: string | null; penalty_currency?: string | null }
    | null
    | undefined,
  offerCurrency: string
): string | null {
  if (!condition?.allowed || !(Number(condition.penalty_amount) > 0)) return null;
  return `${condition.penalty_amount} ${condition.penalty_currency ?? offerCurrency}`;
}

function buildFareRulesSummary(offer: RankableOffer): RankedFlight["fareRules"] {
  const refundCond = offer.conditions.refund_before_departure;
  const refundAllowed = refundCond?.allowed ?? false;
  const refundFee = getRefundFee(refundCond, offer.total_currency);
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
    ...(refundFee ? { refundFee } : {}),
    changeable,
    changePenaltySummary,
  };
}

function countStops(slice: OfferSlice): number {
  return Math.max(0, slice.segments.length - 1);
}

const SEAT_TYPES: Record<string, CabinComfort["seat"]> = {
  recliner: "recliner",
  angle_flat: "angle_flat",
  full_flat: "lie_flat",
  full_flat_pod: "lie_flat",
  private_suite: "private_suite",
};

/** The seat and Wi-Fi on the longest flight of one direction, when the airline gives them. */
function getCabinComfort(slice: OfferSlice): CabinComfort | undefined {
  const longest = slice.segments.reduce((best, segment) =>
    parseIsoDurationToMinutes(segment.duration) > parseIsoDurationToMinutes(best.duration)
      ? segment
      : best
  );
  const amenities = longest.passengers[0]?.cabin?.amenities;
  const seat = SEAT_TYPES[amenities?.seat?.type ?? ""];
  const cost = amenities?.wifi?.available ? amenities.wifi.cost : undefined;
  const wifi = cost === "free" ? "free" : cost === "paid" ? "paid" : undefined;
  if (!seat && !wifi) return undefined;
  return { ...(seat ? { seat } : {}), ...(wifi ? { wifi } : {}) };
}

/**
 * Describes one direction of the trip.
 */
function buildLeg(
  slice: OfferSlice,
  fallbackAirlineIata: string,
  fallbackOrigin: string,
  fallbackDestination: string,
  premiumCabin: boolean
): ReturnFlight {
  const firstSeg = slice.segments[0];
  const lastSeg = slice.segments[slice.segments.length - 1];
  const comfort = premiumCabin ? getCabinComfort(slice) : undefined;

  return {
    flightNumber: `${firstSeg.marketing_carrier.iata_code ?? fallbackAirlineIata}${firstSeg.marketing_carrier_flight_number}`,
    originIata: firstSeg.origin.iata_code ?? fallbackOrigin.toUpperCase(),
    destinationIata:
      lastSeg.destination.iata_code ?? fallbackDestination.toUpperCase(),
    departureTime: firstSeg.departing_at,
    arrivalTime: lastSeg.arriving_at,
    durationMinutes:
      parseIsoDurationToMinutes(slice.duration) ||
      Math.max(
        0,
        Math.round(
          (Date.parse(lastSeg.arriving_at) - Date.parse(firstSeg.departing_at)) /
            60000
        )
      ),
    stops: countStops(slice),
    ...(comfort ? { comfort } : {}),
  };
}

/**
 * Detects round trips whose return departs before the outbound lands. Both times are local
 * to the destination, so they compare directly.
 */
function returnsBeforeArrival(offer: RankableOffer): boolean {
  const [outbound, inbound] = offer.slices;
  if (!inbound) return false;
  const landsAt = outbound.segments[outbound.segments.length - 1].arriving_at;
  return Date.parse(inbound.segments[0].departing_at) <= Date.parse(landsAt);
}

/**
 * Filters unusable offers and scores the rest, best first.
 */
function scoreOffers(
  offers: RankableOffer[],
  criteria: SearchCriteria,
  nowMs: number
): ScoredFlight[] {
  const validOffers = offers.filter((offer) => {
    if (offer.partial) return false;
    if (getUnitsPerUsd(offer.total_currency) === null) {
      console.warn(
        `[TrueCostRanker] Skipped offer ${offer.id}: unsupported currency '${offer.total_currency}'.`
      );
      return false;
    }
    const expiresMs = Date.parse(offer.expires_at);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
    if (
      offer.slices.length === 0 ||
      offer.slices.some((slice) => slice.segments.length === 0)
    ) {
      return false;
    }
    if (returnsBeforeArrival(offer)) return false;
    if (criteria.nonStopOnly && offer.slices.some((s) => countStops(s) > 0)) {
      return false;
    }
    return true;
  });

  const scored = validOffers.map((offer) => {
    const unitsPerUsd = getUnitsPerUsd(offer.total_currency) ?? 1;
    const [outboundSlice, returnSlice] = offer.slices;
    const firstSeg = outboundSlice.segments[0];

    const baseFare = round2(Number(offer.total_amount));
    const checkedBagsIncluded = getIncludedCheckedBags(offer.slices);
    const {
      fee: mandatoryBagFee,
      paidBags,
      estimated: bagFeeEstimated,
      weightKg: extraBagWeightKg,
    } = computeBagFee(
      offer,
      criteria.checkedBags,
      DEFAULT_CHECKED_BAG_FEE_USD * unitsPerUsd
    );

    const totalStops = offer.slices.reduce(
      (sum, slice) => sum + countStops(slice),
      0
    );
    const layovers = getLayoverDurationsMinutes(offer);
    const longLayovers = layovers.filter(
      (mins) => mins > LONG_LAYOVER_THRESHOLD_MINS
    ).length;

    const outsidePreferredTime = !matchesPreferredTimeWindow(
      firstSeg.departing_at,
      criteria.preferredTimeWindow
    );
    const timeWindowPenalty = outsidePreferredTime
      ? TIME_WINDOW_MISMATCH_PENALTY
      : 0;

    const layoverPenaltyScore = round2(
      totalStops * STOP_PENALTY_SCORE +
        longLayovers * LONG_LAYOVER_EXTRA_PENALTY +
        timeWindowPenalty
    );

    const premiumCabin = isPremiumCabin(offer);
    const conciergeFee = getServiceFee(baseFare, offer.total_currency, paidBags, premiumCabin);
    const totalTrueCost = round2(baseFare + mandatoryBagFee + conciergeFee);
    const rankScore = round2(totalTrueCost / unitsPerUsd + layoverPenaltyScore);

    const trueCost: TrueCostBreakdown = {
      currency: offer.total_currency,
      baseFare,
      mandatoryBagFee,
      bagFeeEstimated,
      layoverPenaltyScore,
      conciergeFee,
      totalTrueCost,
    };

    const airlineIata =
      offer.owner.iata_code ?? firstSeg.marketing_carrier.iata_code ?? "";
    const outbound = buildLeg(
      outboundSlice,
      airlineIata,
      criteria.originIata,
      criteria.destinationIata,
      premiumCabin
    );

    return {
      offerId: offer.id,
      offerExpiresAt: offer.expires_at,
      airlineName: offer.owner.name,
      airlineIata,
      ...outbound,
      ...(premiumCabin ? { disruptionCare: "included" as const } : {}),
      ...(returnSlice
        ? {
            returnFlight: buildLeg(
              returnSlice,
              airlineIata,
              criteria.destinationIata,
              criteria.originIata,
              premiumCabin
            ),
          }
        : {}),
      ...(criteria.preferredTimeWindow && criteria.preferredTimeWindow !== "any"
        ? { outsidePreferredTime }
        : {}),
      checkedBagsIncluded,
      ...(extraBagWeightKg ? { extraBagWeightKg } : {}),
      fareRules: buildFareRulesSummary(offer),
      trueCost,
      rankScore,
    };
  });

  return scored.sort((a, b) => a.rankScore - b.rankScore);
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
  return scoreOffers(offers, criteria, nowMs)
    .slice(0, TOP_RESULTS)
    .map((item, idx) => ({ rank: (idx + 1) as 1 | 2, ...item }));
}

/**
 * Finds offers for the same flight(s) as a previously ranked option, with the same or
 * better included bags and fare rules.
 */
export function findSameFlightOffers(
  offers: RankableOffer[],
  selected: RankedFlight,
  criteria: SearchCriteria,
  nowMs: number = Date.now()
): RankableOffer[] {
  const matchingIds = new Set(
    scoreOffers(offers, criteria, nowMs)
      .filter(
        (f) =>
          f.airlineIata === selected.airlineIata &&
          f.flightNumber === selected.flightNumber &&
          f.departureTime === selected.departureTime &&
          f.returnFlight?.flightNumber === selected.returnFlight?.flightNumber &&
          f.returnFlight?.departureTime === selected.returnFlight?.departureTime &&
          f.checkedBagsIncluded >= selected.checkedBagsIncluded &&
          (f.fareRules.refundable || !selected.fareRules.refundable) &&
          (f.fareRules.changeable || !selected.fareRules.changeable)
      )
      .map((f) => f.offerId)
  );
  return offers.filter((offer) => matchingIds.has(offer.id));
}

async function fetchWithTimeout(
  offerId: string,
  fetchOffer: (offerId: string) => Promise<RankableOffer>
): Promise<RankableOffer | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fetchOffer(offerId),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), BAG_PRICING_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ranks offers using real airline bag prices. Duffel search results omit bag prices, so
 * the leading offers that need extra bags are re-fetched one by one before the final
 * ranking. An offer that cannot be fetched keeps its estimated bag fee.
 */
export async function rankOffersWithLiveBagFees(
  offers: RankableOffer[],
  criteria: SearchCriteria,
  fetchOffer: (offerId: string) => Promise<RankableOffer>
): Promise<RankedFlight[]> {
  const offersById = new Map(offers.map((offer) => [offer.id, offer]));
  const attempted = new Set<string>();

  for (let round = 0; round < BAG_PRICING_MAX_ROUNDS; round++) {
    const needsPricing = (flight: ScoredFlight) =>
      flight.trueCost.bagFeeEstimated && !attempted.has(flight.offerId);
    const leaders = scoreOffers([...offersById.values()], criteria, Date.now());
    if (!leaders.slice(0, TOP_RESULTS).some(needsPricing)) break;

    await Promise.all(
      leaders
        .slice(0, BAG_PRICING_SHORTLIST)
        .filter(needsPricing)
        .map(async ({ offerId }) => {
          attempted.add(offerId);
          const priced = await fetchWithTimeout(offerId, fetchOffer);
          if (priced) offersById.set(offerId, priced);
        })
    );
  }

  return rankOffersByTrueCost([...offersById.values()], criteria);
}
