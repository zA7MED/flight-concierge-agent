// Disruption care: an optional extra bought on the checkout page, and included in business and
// first class. If the flight is cancelled or delayed by 2 hours or more, the new flight has no
// service fee. Without it, the normal service fee applies. It is a service, not insurance.
import { getUnitsPerUsd } from "../config/currency.js";
import type { RankedFlight } from "../types.js";
import { getServiceFee, isPremiumCabin, type RankableOffer } from "./trueCostRanker.js";

export const CARE_PRICE_USD = 7;

const round2 = (value: number) => Math.round(value * 100) / 100;

/** The price of disruption care in the ticket's currency. */
export function getCarePrice(currency: string): number {
  return round2(CARE_PRICE_USD * (getUnitsPerUsd(currency) ?? 1));
}

/** The flight with or without bought care in its price. Included care never changes. */
export function withDisruptionCare(flight: RankedFlight, wanted: boolean): RankedFlight {
  if (flight.disruptionCare === "included") return flight;
  const { disruptionCare: _old, ...rest } = flight;
  const { careFee: oldFee = 0, ...trueCost } = flight.trueCost;
  const careFee = wanted ? getCarePrice(trueCost.currency) : 0;
  return {
    ...rest,
    ...(wanted ? { disruptionCare: "bought" as const } : {}),
    trueCost: {
      ...trueCost,
      ...(wanted ? { careFee } : {}),
      totalTrueCost: round2(trueCost.totalTrueCost - oldFee + careFee),
    },
  };
}

export interface RebookingFee {
  serviceFee: number; // For all travelers, in the ticket's currency
  coveredByCare: boolean;
}

/** Our fee for a replacement ticket: the normal service fee, or none with disruption care. */
export function getRebookingFee(offer: RankableOffer, hasCare: boolean): RebookingFee {
  if (hasCare) return { serviceFee: 0, coveredByCare: true };
  const travelers = Math.max(1, offer.passengers.length);
  const perTicket = getServiceFee(
    Number(offer.total_amount) / travelers,
    offer.total_currency,
    0,
    isPremiumCabin(offer)
  );
  return { serviceFee: round2(perTicket * travelers), coveredByCare: false };
}

/** What the traveler pays for a replacement flight. Older alerts were sent without a fee. */
export function getRebookingTotal(option: { fareTotal: number; serviceFee?: number }): number {
  return round2(option.fareTotal + (option.serviceFee ?? 0));
}

/** "300 USD" or "504.70 USD". */
export function formatAmount(amount: number, currency: string): string {
  return `${Number.isInteger(amount) ? amount : amount.toFixed(2)} ${currency}`;
}
