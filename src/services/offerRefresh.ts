// src/services/offerRefresh.ts
import {
  getDuffelErrorInfo,
  getDuffelOfferById,
  searchRawDuffelOffers,
} from "../config/duffel.js";
import { keepBookableOffers } from "../config/webChat.js";
import {
  findSameFlightOffers,
  rankOffersByTrueCost,
  rankOffersWithLiveBagFees,
  type RankableOffer,
} from "./trueCostRanker.js";
import type { RankedFlight, SearchCriteria } from "../types.js";

// Leaves the traveler enough time to review and pay before the airline's offer runs out
const MIN_REMAINING_MS = 5 * 60_000;
const OFFER_GONE_STATUSES = new Set([404, 410, 422]);

export type SelectionResult =
  | { status: "confirmed"; flight: RankedFlight; refreshed: boolean }
  | {
      status: "price_changed";
      flight: RankedFlight;
      previousTotal: number;
      previousCurrency: string;
    }
  | { status: "unavailable"; alternatives: RankedFlight[] };

export interface OfferSource {
  fetchOffer: (offerId: string) => Promise<RankableOffer>;
  searchOffers: (criteria: SearchCriteria) => Promise<RankableOffer[]>;
}

export function createOfferSource(phoneNumber: string): OfferSource {
  return {
    fetchOffer: getDuffelOfferById,
    searchOffers: async (criteria) =>
      keepBookableOffers(phoneNumber, (await searchRawDuffelOffers(criteria)).offers ?? []),
  };
}

function hasTimeLeft(offerExpiresAt: string, nowMs: number): boolean {
  return Date.parse(offerExpiresAt) - nowMs > MIN_REMAINING_MS;
}

/**
 * Re-reads the offer from Duffel. Returns null when it expired or is about to.
 */
async function fetchCurrentFlight(
  selected: RankedFlight,
  criteria: SearchCriteria,
  source: OfferSource,
  nowMs: number
): Promise<RankedFlight | null> {
  if (!hasTimeLeft(selected.offerExpiresAt, nowMs)) return null;

  let offer: RankableOffer;
  try {
    offer = await source.fetchOffer(selected.offerId);
  } catch (err) {
    const { status } = getDuffelErrorInfo(err);
    if (status !== null && OFFER_GONE_STATUSES.has(status)) return null;
    throw err;
  }

  const [flight] = rankOffersByTrueCost([offer], criteria, nowMs);
  return flight && hasTimeLeft(flight.offerExpiresAt, nowMs) ? flight : null;
}

/**
 * Makes sure the flight a traveler picked can still be bought. An expired offer is replaced
 * by a fresh offer for the same flight with the same or better bags and fare rules. A new
 * price is reported as "price_changed" so the traveler can approve it; it is never accepted
 * on their behalf.
 */
export async function resolveSelectedFlight(
  selected: RankedFlight,
  criteria: SearchCriteria,
  source: OfferSource,
  nowMs: number = Date.now()
): Promise<SelectionResult> {
  let flight = await fetchCurrentFlight(selected, criteria, source, nowMs);
  const refreshed = flight === null;

  if (!flight) {
    const offers = await source.searchOffers(criteria);
    [flight = null] = await rankOffersWithLiveBagFees(
      findSameFlightOffers(offers, selected, criteria, nowMs),
      criteria,
      source.fetchOffer
    );
    if (!flight) {
      return {
        status: "unavailable",
        alternatives: await rankOffersWithLiveBagFees(
          offers,
          criteria,
          source.fetchOffer
        ),
      };
    }
  }

  const current: RankedFlight = { ...flight, rank: selected.rank };
  const samePrice =
    current.trueCost.totalTrueCost === selected.trueCost.totalTrueCost &&
    current.trueCost.currency === selected.trueCost.currency;

  return samePrice
    ? { status: "confirmed", flight: current, refreshed }
    : {
        status: "price_changed",
        flight: current,
        previousTotal: selected.trueCost.totalTrueCost,
        previousCurrency: selected.trueCost.currency,
      };
}
