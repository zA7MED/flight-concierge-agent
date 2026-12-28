// src/services/checkoutRecovery.ts
// Finds out what happened to a payment that was interrupted, so nobody pays twice or is left
// without an answer.
import { getDuffelClient } from "../config/duffel.js";
import {
  getBookedOrdersByPhone,
  getFailedCheckoutSessions,
  getSavedProfileByPhone,
  saveBookedOrder,
  updateCheckoutSessionStatus,
} from "../config/supabase.js";
import type { BookedOrder, CheckoutSession, SavedProfile } from "../types.js";

export interface DuffelCreatedOrderLike {
  id: string;
  booking_reference: string;
  total_amount: string;
  total_currency: string;
}

export interface CheckoutRecoveryDeps {
  getSavedProfileByPhone: (phoneNumber: string) => Promise<SavedProfile | null>;
  getBookedOrdersByPhone: (phoneNumber: string, limit?: number) => Promise<BookedOrder[]>;
  saveBookedOrder: (order: BookedOrder) => Promise<BookedOrder>;
  updateCheckoutSessionStatus: (
    sessionId: string,
    status: CheckoutSession["status"]
  ) => Promise<void>;
  /** Null only when Duffel certainly has no such order; throws when it cannot tell. */
  findDuffelOrder: (checkoutSessionId: string) => Promise<DuffelCreatedOrderLike | null>;
  nowMs: () => number;
}

const MAX_ORDERS_TO_CHECK = 1_000;
const MAX_SAVED_ORDERS = 100;
// A payment can only start before the link expires, and takes less than a minute
const SETTLED_AFTER_EXPIRY_MS = 5 * 60 * 1000;

export async function findDuffelOrder(
  checkoutSessionId: string
): Promise<DuffelCreatedOrderLike | null> {
  let checked = 0;
  for await (const { data: order } of getDuffelClient().orders.listWithGenerator()) {
    if (order.metadata?.checkout_session_id === checkoutSessionId) return order;
    if (++checked >= MAX_ORDERS_TO_CHECK) {
      throw new Error(`Order not found among the first ${MAX_ORDERS_TO_CHECK} Duffel orders`);
    }
  }
  return null;
}

export const defaultRecoveryDeps: CheckoutRecoveryDeps = {
  getSavedProfileByPhone,
  getBookedOrdersByPhone,
  saveBookedOrder,
  updateCheckoutSessionStatus,
  findDuffelOrder,
  nowMs: () => Date.now(),
};

/** The booking made with this link. An airline offer can be booked only once. */
export async function findBookingOfCheckout(
  checkout: CheckoutSession,
  deps: Pick<CheckoutRecoveryDeps, "getBookedOrdersByPhone">
): Promise<BookedOrder | null> {
  const orders = await deps.getBookedOrdersByPhone(checkout.phoneNumber, MAX_SAVED_ORDERS);
  return orders.find((order) => order.flight.offerId === checkout.offerId) ?? null;
}

export function buildBookedOrder(
  checkout: CheckoutSession,
  duffelOrder: DuffelCreatedOrderLike,
  passenger: SavedProfile,
  nowMs: number
): BookedOrder {
  return {
    // One ID per link, so the same ticket can never be saved twice
    id: `ord_local_${checkout.sessionId}`,
    duffelOrderId: duffelOrder.id,
    bookingReferencePNR: duffelOrder.booking_reference,
    phoneNumber: checkout.phoneNumber,
    passenger,
    flight: checkout.flightSummary,
    totalPaid: checkout.flightSummary.trueCost.totalTrueCost,
    currency: duffelOrder.total_currency || checkout.flightSummary.trueCost.currency,
    status: "confirmed",
    createdAt: new Date(nowMs).toISOString(),
  };
}

export type SettledCheckout =
  | { status: "booked"; order: BookedOrder }
  | { status: "not_booked" }
  | { status: "unknown" };

/**
 * Settles a link whose payment was interrupted (status "failed"): the ticket is saved if the
 * airline issued it, and the link is closed if it certainly did not. Never books anything.
 */
export async function settleFailedCheckout(
  checkout: CheckoutSession,
  deps: CheckoutRecoveryDeps = defaultRecoveryDeps
): Promise<SettledCheckout> {
  try {
    let order = await findBookingOfCheckout(checkout, deps);
    if (!order) {
      const duffelOrder = await deps.findDuffelOrder(checkout.sessionId);
      if (!duffelOrder) {
        if (deps.nowMs() < Date.parse(checkout.expiresAt) + SETTLED_AFTER_EXPIRY_MS) {
          return { status: "unknown" };
        }
        await deps.updateCheckoutSessionStatus(checkout.sessionId, "expired");
        return { status: "not_booked" };
      }
      const passenger = await deps.getSavedProfileByPhone(checkout.phoneNumber);
      if (!passenger) return { status: "unknown" };
      order = await deps.saveBookedOrder(
        buildBookedOrder(checkout, duffelOrder, passenger, deps.nowMs())
      );
    }
    await deps.updateCheckoutSessionStatus(checkout.sessionId, "confirmed");
    return { status: "booked", order };
  } catch (err) {
    console.error(
      `[CheckoutRecovery] Could not check session=${checkout.sessionId}: ${err instanceof Error ? err.message : String(err)}`
    );
    return { status: "unknown" };
  }
}

/** Settles every interrupted payment of a traveler, so the chat can say what happened. */
export async function settleFailedCheckouts(
  phoneNumber: string
): Promise<Array<SettledCheckout & { checkout: CheckoutSession }>> {
  const checkouts = await getFailedCheckoutSessions(phoneNumber);
  return Promise.all(
    checkouts.map(async (checkout) => ({ ...(await settleFailedCheckout(checkout)), checkout }))
  );
}
