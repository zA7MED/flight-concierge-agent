// src/tools/bookingTools.ts
import crypto from "node:crypto";
import type { SeatMap } from "@duffel/api/types";
import { tool, type RunContext } from "@openai/agents";
import { z } from "zod";
import {
  getDuffelClient,
  getDuffelErrorInfo,
  getDuffelOfferById,
  getDuffelSeatMaps,
} from "../config/duffel.js";
import {
  createCheckoutSession,
  expirePendingCheckoutSessions,
  getBookedOrdersByPhone,
  getSavedProfileByPhone,
  inferGenderFromTitle,
  saveProfile,
  updateBookedOrderStatus,
  upsertSession,
} from "../config/supabase.js";
import {
  createOfferSource,
  resolveSelectedFlight,
  type SelectionResult,
} from "../services/offerRefresh.js";
import { resolveReplyVoice } from "../services/arabicDialect.js";
import { settleFailedCheckouts } from "../services/checkoutRecovery.js";
import { buildSeatMaps, type SeatOffer } from "../services/seatSelection.js";
import { asksForSeat } from "../services/travelerEvidence.js";
import {
  askForTravelerDetails,
  askToCheckTravelerDetails,
  explainOneTraveler,
  formatAlternatives,
  formatCheckoutLink,
} from "../services/chatMessages.js";
import {
  checkTravelerDetails,
  getMissingPassengerFields,
  type TravelerDetails,
} from "../services/travelerDetails.js";
import {
  getRefundFee,
  getServiceFee,
  isPremiumCabin,
  selectCheckedBags,
} from "../services/trueCostRanker.js";
import type {
  AgentSessionState,
  BookedOrder,
  CheckoutSession,
  RankedFlight,
  SavedProfile,
  SearchCriteria,
} from "../types.js";

export { getMissingPassengerFields };

/**
 * HARD SAFETY WALL:
 * Agent 2 ONLY has access to these tools. None of them can book or charge.
 * Neither Agent 1 nor Agent 2 may ever hold a create_order / confirm_booking tool.
 */
export const BOOKING_AGENT_TOOL_NAMES = [
  "get_offer_details",
  "create_checkout_link",
  "save_traveler_details",
  "return_to_search",
  "get_my_bookings",
  "request_order_cancellation",
  "confirm_order_cancellation",
] as const;

/**
 * The saved session plus details that only matter during one turn.
 */
export interface BookingAgentContext extends AgentSessionState {
  userMessages?: string[];
  priceChangedThisTurn?: boolean; // The traveler has not seen the new price yet
  detailsSavedThisTurn?: boolean; // The traveler has not checked them yet
  detailsRefusedThisTurn?: boolean; // The reply may name a value that was not saved
  cancellationQuotedThisTurn?: boolean; // The traveler has not seen the refund quote yet
  returnToSearch?: boolean;
}

const CHECKOUT_LINK_TTL_MS = 15 * 60 * 1000;
const SEAT_CHECK_TIMEOUT_MS = 4_000;

export interface DuffelOfferLike extends SeatOffer {
  id: string;
  expires_at: string;
  total_amount: string;
  passenger_identity_documents_required?: boolean;
  conditions?: {
    refund_before_departure?: {
      allowed?: boolean;
      penalty_amount?: string | null;
      penalty_currency?: string | null;
    } | null;
    change_before_departure?: {
      allowed?: boolean;
      penalty_amount?: string | null;
      penalty_currency?: string | null;
    } | null;
  };
}

export interface DuffelCancellationQuoteLike {
  id: string;
  order_id: string;
  refund_amount: string | null;
  refund_currency: string | null;
  refund_to?: string;
  expires_at?: string;
  confirmed_at?: string | null;
}

export interface BookingToolDeps {
  expirePendingCheckoutSessions: (phoneNumber: string) => Promise<void>;
  resolveFlight: (
    flight: RankedFlight,
    criteria: SearchCriteria,
    phoneNumber: string
  ) => Promise<SelectionResult>;
  saveProfile: (profile: SavedProfile) => Promise<SavedProfile>;
  getDuffelOfferById: (offerId: string) => Promise<DuffelOfferLike>;
  getSeatMaps: (offerId: string) => Promise<SeatMap[]>;
  getSavedProfileByPhone: (phoneNumber: string) => Promise<SavedProfile | null>;
  createCheckoutSession: (checkout: CheckoutSession) => Promise<CheckoutSession>;
  upsertSession: (session: AgentSessionState) => Promise<AgentSessionState>;
  getBookedOrdersByPhone?: (phoneNumber: string, limit?: number) => Promise<BookedOrder[]>;
  settleFailedCheckouts?: typeof settleFailedCheckouts;
  updateBookedOrderStatus?: (orderId: string, status: BookedOrder["status"]) => Promise<void>;
  createDuffelOrderCancellation?: (duffelOrderId: string) => Promise<DuffelCancellationQuoteLike>;
  listDuffelOrderCancellations?: (duffelOrderId: string) => Promise<DuffelCancellationQuoteLike[]>;
  confirmDuffelOrderCancellation?: (cancellationId: string) => Promise<DuffelCancellationQuoteLike>;
  nowMs: () => number;
  getBaseUrl: () => string;
}

const defaultDeps: BookingToolDeps = {
  expirePendingCheckoutSessions,
  resolveFlight: (flight, criteria, phoneNumber) =>
    resolveSelectedFlight(flight, criteria, createOfferSource(phoneNumber)),
  saveProfile,
  getDuffelOfferById,
  getSeatMaps: (offerId) => getDuffelSeatMaps(offerId, SEAT_CHECK_TIMEOUT_MS),
  getSavedProfileByPhone,
  createCheckoutSession,
  upsertSession,
  getBookedOrdersByPhone,
  settleFailedCheckouts,
  updateBookedOrderStatus,
  createDuffelOrderCancellation: async (duffelOrderId: string) => {
    const res = await getDuffelClient().orderCancellations.create({
      order_id: duffelOrderId,
    });
    return {
      id: res.data.id,
      order_id: res.data.order_id,
      refund_amount: res.data.refund_amount,
      refund_currency: res.data.refund_currency,
      refund_to: res.data.refund_to,
      expires_at: res.data.expires_at,
      confirmed_at: res.data.confirmed_at,
    };
  },
  listDuffelOrderCancellations: async (duffelOrderId: string) => {
    const res = await getDuffelClient().orderCancellations.list({
      order_id: duffelOrderId,
    });
    return (res.data ?? []).map((c) => ({
      id: c.id,
      order_id: c.order_id,
      refund_amount: c.refund_amount,
      refund_currency: c.refund_currency,
      refund_to: c.refund_to,
      expires_at: c.expires_at,
      confirmed_at: c.confirmed_at,
    }));
  },
  confirmDuffelOrderCancellation: async (cancellationId: string) => {
    const res = await getDuffelClient().orderCancellations.confirm(cancellationId);
    return {
      id: res.data.id,
      order_id: res.data.order_id,
      refund_amount: res.data.refund_amount,
      refund_currency: res.data.refund_currency,
      refund_to: res.data.refund_to,
      expires_at: res.data.expires_at,
      confirmed_at: res.data.confirmed_at,
    };
  },
  nowMs: () => Date.now(),
  getBaseUrl: () => {
    const url = (process.env.BASE_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
    return /^https?:\/\//i.test(url) ? url : `https://${url}`;
  },
};

/**
 * Checks the picked flight against live Duffel data, refreshing an expired offer, and keeps
 * the session's options in step with what the traveler is told.
 */
async function refreshSelection(
  selected: RankedFlight,
  session: BookingAgentContext,
  deps: BookingToolDeps
): Promise<
  | { status: "ready"; flight: RankedFlight }
  | { status: "price_changed"; flight: RankedFlight; priceChange: PriceChange }
  | { status: "unavailable"; alternatives: RankedFlight[] }
  | { status: "error"; error: string }
> {
  if (!session.lastSearchCriteria) {
    return { status: "error", error: "The original search details are missing. Search again." };
  }

  let result: SelectionResult;
  try {
    result = await deps.resolveFlight(
      selected,
      session.lastSearchCriteria,
      session.phoneNumber
    );
  } catch (err) {
    return {
      status: "error",
      error: `Failed to verify the live offer: ${getDuffelErrorInfo(err).message}`,
    };
  }

  if (result.status === "unavailable") {
    session.lastRankedFlights = result.alternatives;
    await deps.upsertSession(session);
    return result;
  }

  const { flight } = result;
  session.lastRankedFlights = session.lastRankedFlights.map((existing) =>
    existing === selected ? flight : existing
  );
  await deps.upsertSession(session);
  if (result.status === "confirmed") return { status: "ready", flight };

  session.priceChangedThisTurn = true;
  return {
    status: "price_changed",
    flight,
    priceChange: {
      previousTotal: result.previousTotal,
      previousCurrency: result.previousCurrency,
      newTotal: flight.trueCost.totalTrueCost,
      newCurrency: flight.trueCost.currency,
    },
  };
}

/**
 * Reads the live offer, and whether the checkout page can show its seats. The seat check never
 * blocks a booking; seatsOffered is undefined when the airline did not answer in time.
 */
async function getLiveOffer(
  offerId: string,
  deps: BookingToolDeps
): Promise<{ liveOffer: DuffelOfferLike; seatsOffered: boolean | undefined }> {
  const [liveOffer, seatMaps] = await Promise.all([
    deps.getDuffelOfferById(offerId),
    deps.getSeatMaps(offerId).catch(() => null),
  ]);
  return {
    liveOffer,
    seatsOffered: seatMaps ? buildSeatMaps(seatMaps, liveOffer).length > 0 : undefined,
  };
}

function findSelectedFlight(
  session: BookingAgentContext | undefined,
  offerId: string | null,
  optionRank: number | null
): RankedFlight | null {
  const ranked = session?.lastRankedFlights ?? [];
  if (offerId) {
    const byId = ranked.find((f) => f.offerId === offerId.trim());
    if (byId) return byId;
  }
  if (optionRank === 1 || optionRank === 2) {
    const byRank = ranked.find((f) => f.rank === optionRank);
    if (byRank) return byRank;
  }
  return null;
}

async function resolveProfile(
  session: AgentSessionState | undefined,
  deps: BookingToolDeps
): Promise<SavedProfile | null> {
  if (session?.savedProfile) {
    return session.savedProfile;
  }
  if (!session?.phoneNumber) {
    return null;
  }
  const fetched = await deps.getSavedProfileByPhone(session.phoneNumber);
  if (fetched && session) {
    session.savedProfile = fetched;
    await deps.upsertSession(session);
  }
  return fetched;
}

function buildDetailedFareRules(
  flight: RankedFlight,
  liveOffer: DuffelOfferLike | null
): {
  refundable: boolean;
  refundSummary: string;
  changeable: boolean;
  changePenaltySummary: string;
} {
  if (!liveOffer?.conditions) {
    return {
      refundable: flight.fareRules.refundable,
      refundSummary: flight.fareRules.refundable
        ? "Refundable before departure"
        : "Non-refundable before departure",
      changeable: flight.fareRules.changeable,
      changePenaltySummary: flight.fareRules.changePenaltySummary,
    };
  }

  const refundCond = liveOffer.conditions.refund_before_departure;
  const refundable = refundCond?.allowed ?? flight.fareRules.refundable;
  const refundSummary = refundable
    ? refundCond?.penalty_amount
      ? `Refundable before departure (${refundCond.penalty_amount} ${refundCond.penalty_currency ?? liveOffer.total_currency} fee)`
      : "Refundable before departure with no airline penalty"
    : "Non-refundable before departure";

  const changeCond = liveOffer.conditions.change_before_departure;
  const changeable = changeCond?.allowed ?? flight.fareRules.changeable;
  const changePenaltySummary = changeable
    ? changeCond?.penalty_amount
      ? `Changeable (${changeCond.penalty_amount} ${changeCond.penalty_currency ?? liveOffer.total_currency} fee)`
      : "Changeable with no airline fee"
    : "Changes not permitted";

  return {
    refundable,
    refundSummary,
    changeable,
    changePenaltySummary,
  };
}

export interface DetailedFareRules {
  refundable: boolean;
  refundSummary: string;
  changeable: boolean;
  changePenaltySummary: string;
}

export interface PriceChange {
  previousTotal: number;
  previousCurrency: string;
  newTotal: number;
  newCurrency: string;
}

export interface GetOfferDetailsResult {
  valid: boolean;
  expired: boolean;
  readyForCheckout: boolean;
  offerId?: string;
  rank?: 1 | 2;
  offerExpiresAt?: string;
  flightSummary?: RankedFlight;
  trueCost?: RankedFlight["trueCost"];
  requestedCheckedBags?: number;
  seatChoice?: string;
  extraBagsUnavailable?: boolean;
  priceChange?: PriceChange;
  alternatives?: RankedFlight[];
  fareRules?: DetailedFareRules;
  traveler?: {
    profileId: string;
    fullName: string;
    email: string;
    hasPassportOnFile: boolean;
  } | null;
  passportRequired?: boolean;
  missingPassengerFields?: string[];
  askTravelerText?: string; // Asks for all missing details at once
  replyText?: string; // Sent to the traveler as it is
  message?: string;
  error?: string;
}

export interface CreateCheckoutLinkResult {
  created: boolean;
  expired?: boolean;
  priceChange?: PriceChange;
  alternatives?: RankedFlight[];
  extraBagsUnavailable?: boolean;
  missingPassengerFields?: string[];
  sessionId?: string;
  checkoutUrl?: string;
  expiresAt?: string;
  travelerName?: string;
  totalTrueCost?: number;
  currency?: string;
  trueCost?: RankedFlight["trueCost"];
  fareRules?: DetailedFareRules;
  flightSummary?: RankedFlight;
  safetyNotice?: string;
  replyText?: string; // Sent to the traveler as it is
  error?: string;
}

function describeAlternatives(session: BookingAgentContext, flights: RankedFlight[]): string {
  return formatAlternatives(
    flights,
    session.lastSearchCriteria?.checkedBags ?? 0,
    resolveReplyVoice(session)
  );
}

function describeSeatChoice(seatsOffered: boolean | undefined): string {
  if (seatsOffered === undefined) {
    return "Unknown. The payment page shows the seats if this airline offers them; if not, they ask at check-in.";
  }
  return seatsOffered
    ? "Available: the traveler picks the seat on the payment page, before paying."
    : "Not available here for this flight: the traveler asks the airline at check-in.";
}

export async function executeGetOfferDetails(
  input: { offerId: string | null; optionRank: number | null },
  session: BookingAgentContext | undefined,
  deps: BookingToolDeps = defaultDeps
): Promise<GetOfferDetailsResult> {
  const picked = findSelectedFlight(session, input.offerId, input.optionRank);
  if (!session || !picked) {
    return {
      valid: false,
      expired: false,
      readyForCheckout: false,
      error:
        "No matching flight option found in the current session. Ask the traveler to choose Option 1 or Option 2, or call return_to_search if they want other flights.",
    };
  }

  const checked = await refreshSelection(picked, session, deps);
  if (checked.status === "error") {
    return { valid: false, expired: false, readyForCheckout: false, error: checked.error };
  }
  if (checked.status === "unavailable") {
    return {
      valid: false,
      expired: true,
      readyForCheckout: false,
      alternatives: checked.alternatives,
      replyText: describeAlternatives(session, checked.alternatives),
    };
  }

  const selected = checked.flight;
  let liveOffer: DuffelOfferLike;
  let seatsOffered: boolean | undefined;
  try {
    ({ liveOffer, seatsOffered } = await getLiveOffer(selected.offerId, deps));
  } catch (err) {
    return {
      valid: false,
      expired: false,
      readyForCheckout: false,
      offerId: selected.offerId,
      error: `Failed to verify the live offer: ${getDuffelErrorInfo(err).message}`,
    };
  }

  const detailedFareRules = buildDetailedFareRules(selected, liveOffer);
  const refundFee = getRefundFee(
    liveOffer.conditions?.refund_before_departure,
    liveOffer.total_currency
  );
  selected.offerExpiresAt = liveOffer.expires_at;
  selected.fareRules = {
    refundable: detailedFareRules.refundable,
    ...(refundFee ? { refundFee } : {}),
    changeable: detailedFareRules.changeable,
    changePenaltySummary: detailedFareRules.changePenaltySummary,
  };

  const profile = await resolveProfile(session, deps);
  const passportRequired = Boolean(liveOffer.passenger_identity_documents_required);
  const missingPassengerFields = getMissingPassengerFields(
    profile,
    passportRequired
  );
  selected.passportRequired = passportRequired;
  await deps.upsertSession(session);
  const askTravelerText = askForTravelerDetails(
    missingPassengerFields,
    resolveReplyVoice(session)
  );

  const requestedBags =
    session?.lastSearchCriteria?.checkedBags ??
    profile?.defaultCheckedBags ??
    selected.checkedBagsIncluded;

  const extraBagsUnavailable = selectCheckedBags(liveOffer, requestedBags).unpriced > 0;
  const messages: string[] = [];
  if (checked.status === "price_changed") {
    messages.push(
      "The price changed. Tell the traveler the previous and new total and ask whether they accept. Do NOT create a checkout link in this reply."
    );
  }
  if (missingPassengerFields.length > 0) {
    messages.push(
      "Traveler details are incomplete. Do NOT create a checkout link yet. If the traveler wants to book, reply with askTravelerText exactly and nothing else. That list is complete. Once they answer, call save_traveler_details with null for anything not in the list; never ask for more."
    );
  }
  if (extraBagsUnavailable) {
    messages.push(
      "The airline does not sell the extra checked bag online. Say so and ask whether to continue without it or choose another option."
    );
  }

  return {
    valid: true,
    expired: false,
    readyForCheckout: messages.length === 0,
    offerId: selected.offerId,
    rank: selected.rank,
    offerExpiresAt: liveOffer.expires_at,
    flightSummary: selected,
    trueCost: selected.trueCost,
    requestedCheckedBags: requestedBags,
    seatChoice: describeSeatChoice(seatsOffered),
    extraBagsUnavailable,
    ...(checked.status === "price_changed" ? { priceChange: checked.priceChange } : {}),
    fareRules: detailedFareRules,
    traveler: profile
      ? {
          profileId: profile.id,
          fullName: `${profile.givenName} ${profile.familyName}`,
          email: profile.email,
          hasPassportOnFile: Boolean(profile.passportNumber),
        }
      : null,
    passportRequired,
    missingPassengerFields,
    ...(askTravelerText ? { askTravelerText } : {}),
    ...(messages.length > 0 ? { message: messages.join(" ") } : {}),
  };
}

export async function executeCreateCheckoutLink(
  input: { offerId: string; continueWithoutExtraBags?: boolean },
  session: BookingAgentContext | undefined,
  deps: BookingToolDeps = defaultDeps
): Promise<CreateCheckoutLinkResult> {
  if (!session) {
    return {
      created: false,
      error: "Active session context is required to create a checkout link.",
    };
  }
  if (session.priceChangedThisTurn) {
    return {
      created: false,
      error:
        "The price changed and the traveler has not accepted it yet. Tell them the new total and wait for their answer.",
    };
  }

  if (session.detailsSavedThisTurn) {
    return {
      created: false,
      error:
        "The traveler has not checked the saved details yet. Repeat the details, ask if they are correct, and wait for their answer.",
    };
  }

  const picked = session.lastRankedFlights.find(
    (f) => f.offerId === input.offerId.trim()
  );
  if (!picked) {
    return {
      created: false,
      error:
        "Selected offerId was not found in the current session's ranked flights. Verify the offer first with get_offer_details.",
    };
  }

  const checked = await refreshSelection(picked, session, deps);
  if (checked.status === "error") {
    return { created: false, error: checked.error };
  }
  if (checked.status === "unavailable") {
    return {
      created: false,
      expired: true,
      alternatives: checked.alternatives,
      replyText: describeAlternatives(session, checked.alternatives),
      error: "That flight is no longer on sale.",
    };
  }
  if (checked.status === "price_changed") {
    return {
      created: false,
      priceChange: checked.priceChange,
      error:
        "The price changed. Tell the traveler the previous and new total and ask whether they accept.",
    };
  }

  const selected = checked.flight;
  const now = deps.nowMs();
  let liveOffer: DuffelOfferLike;
  let seatsOffered: boolean | undefined;
  try {
    ({ liveOffer, seatsOffered } = await getLiveOffer(selected.offerId, deps));
  } catch (err) {
    return {
      created: false,
      error: `Unable to verify live offer before checkout link generation: ${getDuffelErrorInfo(err).message}`,
    };
  }
  const liveExpiresMs = Date.parse(liveOffer.expires_at);

  const requestedBags =
    session.lastSearchCriteria?.checkedBags ?? selected.checkedBagsIncluded;
  const dropExtraBags = selectCheckedBags(liveOffer, requestedBags).unpriced > 0;
  if (dropExtraBags && !input.continueWithoutExtraBags) {
    return {
      created: false,
      extraBagsUnavailable: true,
      error:
        "The airline does not sell the extra checked bag online. Ask whether to continue without it or choose another option.",
    };
  }

  const profile = await resolveProfile(session, deps);
  const passportRequired = Boolean(liveOffer.passenger_identity_documents_required);
  const missingFields = getMissingPassengerFields(profile, passportRequired);
  if (!profile || missingFields.length > 0) {
    const askTravelerText = askForTravelerDetails(missingFields, resolveReplyVoice(session));
    return {
      created: false,
      missingPassengerFields: missingFields,
      ...(askTravelerText ? { replyText: askTravelerText } : {}),
      error: `Cannot create checkout link until required traveler details are available: ${missingFields.join(", ")}.`,
    };
  }

  const sessionId = `chk_${crypto.randomUUID()}`;
  const token = crypto.randomBytes(24).toString("base64url");
  const createdAtIso = new Date(now).toISOString();
  const maxCheckoutExpiryMs = now + CHECKOUT_LINK_TTL_MS;
  const effectiveExpiryMs = Number.isFinite(liveExpiresMs)
    ? Math.min(maxCheckoutExpiryMs, liveExpiresMs)
    : maxCheckoutExpiryMs;
  const expiresAtIso = new Date(effectiveExpiryMs).toISOString();
  const checkoutUrl = `${deps.getBaseUrl()}/checkout/${token}`;

  const detailedFareRules = buildDetailedFareRules(selected, liveOffer);
  const refundFee = getRefundFee(
    liveOffer.conditions?.refund_before_departure,
    liveOffer.total_currency
  );
  const { baseFare, currency } = selected.trueCost;
  const feeWithoutBags = getServiceFee(baseFare, currency, 0, isPremiumCabin(liveOffer));
  const snapshotFlight: RankedFlight = {
    ...selected,
    ...(seatsOffered === undefined ? {} : { seatsOffered }),
    ...(dropExtraBags
      ? {
          requestedCheckedBags: selected.checkedBagsIncluded,
          trueCost: {
            ...selected.trueCost,
            mandatoryBagFee: 0,
            bagFeeEstimated: false,
            conciergeFee: feeWithoutBags,
            totalTrueCost: Math.round((baseFare + feeWithoutBags) * 100) / 100,
          },
        }
      : { requestedCheckedBags: requestedBags }),
    offerExpiresAt: liveOffer.expires_at,
    fareRules: {
      refundable: detailedFareRules.refundable,
      ...(refundFee ? { refundFee } : {}),
      changeable: detailedFareRules.changeable,
      changePenaltySummary: detailedFareRules.changePenaltySummary,
    },
  };

  const pendingCheckout: CheckoutSession = {
    sessionId,
    token,
    phoneNumber: session.phoneNumber,
    passengerId: profile.id,
    offerId: selected.offerId,
    flightSummary: snapshotFlight,
    status: "pending",
    checkoutUrl,
    createdAt: createdAtIso,
    expiresAt: expiresAtIso,
  };

  await deps.expirePendingCheckoutSessions(session.phoneNumber);
  const saved = await deps.createCheckoutSession(pendingCheckout);

  session.activeAgent = "booking_agent";
  session.activeCheckoutSessionId = saved.sessionId;
  await deps.upsertSession(session);

  return {
    created: true,
    sessionId: saved.sessionId,
    checkoutUrl: saved.checkoutUrl,
    expiresAt: saved.expiresAt,
    travelerName: `${profile.givenName} ${profile.familyName}`,
    totalTrueCost: snapshotFlight.trueCost.totalTrueCost,
    currency: snapshotFlight.trueCost.currency,
    trueCost: snapshotFlight.trueCost,
    fareRules: detailedFareRules,
    flightSummary: snapshotFlight,
    replyText: formatCheckoutLink(
      saved,
      profile,
      resolveReplyVoice(session),
      asksForSeat(session.userMessages ?? [])
    ),
    safetyNotice:
      "NO ORDER HAS BEEN CREATED YET. Ticket issuance happens strictly after the traveler opens checkoutUrl and clicks Confirm & Pay.",
  };
}

const getOfferDetailsParams = z.object({
  offerId: z
    .string()
    .nullable()
    .describe(
      "Exact Duffel offer ID (off_...) from SESSION CONTEXT, or null if selecting by optionRank."
    ),
  optionRank: z
    .number()
    .int()
    .min(1)
    .max(2)
    .nullable()
    .describe("Option rank (1 or 2) from lastRankedFlights, or null if offerId is passed."),
});

const createCheckoutLinkParams = z.object({
  offerId: z
    .string()
    .min(1)
    .describe("Exact Duffel offer ID (off_...) verified as non-expired by get_offer_details."),
  continueWithoutExtraBags: z
    .boolean()
    .describe(
      "True only if you told the traveler the extra checked bag is unavailable and they agreed to fly without it."
    ),
});

const saveTravelerDetailsParams = z.object({
  title: z
    .enum(["mr", "ms", "mrs"])
    .nullable()
    .describe(
      "Work this out from the first name; never ask the traveler. Null only if a title is already saved and they did not correct it."
    ),
  givenName: z.string().nullable().describe("First name exactly as written by the traveler."),
  familyName: z.string().nullable().describe("Family name exactly as written by the traveler."),
  dateOfBirth: z.string().nullable().describe("YYYY-MM-DD"),
  email: z.string().nullable(),
  passportNumber: z
    .string()
    .nullable()
    .describe("Null if the traveler did not give one. Do not ask for it."),
  passportExpiry: z.string().nullable().describe("YYYY-MM-DD, or null if not given."),
  nationality: z.string().nullable().describe("Two-letter country code, e.g. AE or EG, or null if not given."),
});

export async function executeSaveTravelerDetails(
  input: TravelerDetails,
  session: BookingAgentContext | undefined,
  deps: BookingToolDeps = defaultDeps
) {
  if (!session) {
    return { saved: false, message: "Active session context is required." };
  }

  const profile = await resolveProfile(session, deps);
  const { accepted, ...problems } = checkTravelerDetails(
    input,
    profile,
    session.userMessages ?? [],
    deps.nowMs()
  );
  const voice = resolveReplyVoice(session);
  if (profile && problems.otherTraveler) {
    return { saved: false, ...problems, replyText: explainOneTraveler(profile, voice) };
  }
  const merged = {
    ...profile,
    ...accepted,
    id: profile?.id ?? `prof_${crypto.randomUUID()}`,
    phoneNumber: session.phoneNumber,
    defaultCheckedBags:
      profile?.defaultCheckedBags ?? session.lastSearchCriteria?.checkedBags ?? 1,
    preferredLanguage: profile?.preferredLanguage ?? session.language,
  } as SavedProfile;

  // Passport details can be saved later, but are always asked for together with the rest
  const passportRequired = session.lastRankedFlights.some((flight) => flight.passportRequired);
  const missing = getMissingPassengerFields(merged, passportRequired);
  const hasProblems = problems.invalid.length > 0 || problems.notSaid.length > 0;
  session.detailsRefusedThisTurn = hasProblems;
  const askTravelerText = hasProblems ? null : askForTravelerDetails(missing, voice);
  const details = {
    title: merged.title,
    fullName: `${merged.givenName} ${merged.familyName}`,
    dateOfBirth: merged.dateOfBirth,
    email: merged.email,
    nationality: merged.nationality ?? null,
  };
  if (missing.length === 0 && !hasProblems && Object.keys(accepted).length === 0) {
    return {
      saved: false,
      ...problems,
      details,
      message:
        problems.notCorrected.length > 0
          ? "Nothing was changed: the traveler did not write these new values in their latest messages. The details above are the saved ones. If they say something is wrong, ask them to write the correct value. If they said the details are correct, go on with the booking."
          : "Nothing to change: the details above are already saved. If the traveler said they are correct, go on with the booking.",
    };
  }
  if (getMissingPassengerFields(merged).length > 0 || Object.keys(accepted).length === 0) {
    if (missing.length === 1 && missing[0] === "title") {
      return {
        saved: false,
        missing,
        ...problems,
        message:
          "Nothing was saved. Work the title out from the first name and call this again with all details. Do not ask the traveler.",
      };
    }
    return {
      saved: false,
      missing,
      ...problems,
      ...(askTravelerText ? { replyText: askTravelerText } : {}),
      message:
        "Nothing was saved. In one message, ask for the missing or invalid details. Names must be in English letters as on the passport, the traveler must be an adult, and details in notSaid must come from the traveler, not from you.",
    };
  }

  merged.gender =
    accepted.title || !profile?.gender ? inferGenderFromTitle(merged.title) : profile.gender;
  session.savedProfile = await deps.saveProfile(merged);
  session.detailsSavedThisTurn = true;
  await deps.upsertSession(session);
  return {
    saved: true,
    ...problems,
    details,
    ...(missing.length > 0 ? { missing } : {}),
    ...(hasProblems
      ? {
          message:
            "Tell the traveler which details were not accepted and why, and ask for them again in one message.",
        }
      : {
          replyText: askTravelerText ?? askToCheckTravelerDetails(merged, voice),
        }),
  };
}

const requestOrderCancellationParams = z.object({
  bookingReferencePNR: z
    .string()
    .nullable()
    .describe(
      "Optional 6-character airline PNR to cancel; pass null to use the traveler's most recent confirmed booking."
    ),
});

const confirmOrderCancellationParams = z.object({
  cancellationId: z
    .string()
    .nullable()
    .describe(
      "Optional Duffel cancellation quote ID (ore_...); pass null to automatically use the latest pending Duffel quote for the PNR."
    ),
  bookingReferencePNR: z
    .string()
    .nullable()
    .describe(
      "6-character airline PNR being cancelled, or null to use the traveler's most recent confirmed booking."
    ),
});

const EXPLICIT_CANCEL_CONFIRM_PATTERN =
  /\b(yes|yeah|yep|confirm|confirmed|proceed|go ahead|cancel it|cancel now|do it|sure|ok|okay)\b|(نعم|أيوة|ايوه|أيوه|ايه|أكيد|اكيد|تمام|موافق|تأكيد|تاكيد|ألغ|الغ|إلغاء|الغاء|احذف)/i;

export async function executeGetMyBookings(
  session: BookingAgentContext | undefined,
  deps: BookingToolDeps = defaultDeps
) {
  if (!session?.phoneNumber) {
    return {
      found: false,
      bookings: [],
      message: "No active traveler phone number in session.",
    };
  }

  // First, so a ticket whose payment was interrupted is already in the list below
  const interrupted =
    (await deps.settleFailedCheckouts?.(session.phoneNumber).catch(() => [])) ?? [];
  const fetchOrders = deps.getBookedOrdersByPhone ?? defaultDeps.getBookedOrdersByPhone!;
  const orders = await fetchOrders(session.phoneNumber, 5);

  return {
    ...(interrupted.length > 0
      ? {
          interruptedPayments: interrupted.map(({ status, checkout }) => ({
            result: status,
            airlineName: checkout.flightSummary.airlineName,
            route: `${checkout.flightSummary.originIata}-${checkout.flightSummary.destinationIata}`,
            departureTime: checkout.flightSummary.departureTime,
            triedAt: checkout.createdAt,
          })),
          interruptedPaymentsMessage:
            "Tell the traveler about each one. booked: the ticket was issued and is in bookings. not_booked: no ticket was issued and nothing was charged, so they can book again. unknown: the airline has not confirmed yet, so they must not pay again and should ask in a few minutes.",
        }
      : {}),
    found: orders.length > 0,
    count: orders.length,
    bookings: orders.map((o) => ({
      orderId: o.id,
      duffelOrderId: o.duffelOrderId,
      bookingReferencePNR: o.bookingReferencePNR,
      status: o.status,
      travelerName: `${o.passenger.givenName} ${o.passenger.familyName}`,
      airlineName: o.flight.airlineName,
      flightNumber: o.flight.flightNumber,
      originIata: o.flight.originIata,
      destinationIata: o.flight.destinationIata,
      departureTime: o.flight.departureTime,
      arrivalTime: o.flight.arrivalTime,
      returnFlight: o.flight.returnFlight ?? null,
      seats: o.flight.seats?.map(({ designator, originIata, destinationIata }) =>
        `${designator} (${originIata}-${destinationIata})`
      ) ?? [],
      disruptionCare: Boolean(o.flight.disruptionCare),
      totalPaid: o.totalPaid,
      currency: o.currency,
      fareRules: o.flight.fareRules,
      bookedAt: o.createdAt,
    })),
  };
}

export async function executeRequestOrderCancellation(
  input: { bookingReferencePNR: string | null },
  session: BookingAgentContext | undefined,
  deps: BookingToolDeps = defaultDeps
) {
  if (!session?.phoneNumber) {
    return { quoted: false, error: "Active session is required." };
  }

  const fetchOrders = deps.getBookedOrdersByPhone ?? defaultDeps.getBookedOrdersByPhone!;
  const createCancellation =
    deps.createDuffelOrderCancellation ?? defaultDeps.createDuffelOrderCancellation!;

  const orders = await fetchOrders(session.phoneNumber, 10);
  const pnrQuery = input.bookingReferencePNR?.trim().toUpperCase() || null;

  const target = pnrQuery
    ? orders.find((o) => o.bookingReferencePNR.toUpperCase() === pnrQuery)
    : orders.find((o) => o.status === "confirmed");

  if (!target) {
    return {
      quoted: false,
      error: pnrQuery
        ? `No booking with PNR ${pnrQuery} was found for this traveler.`
        : "You have no active confirmed bookings to cancel.",
    };
  }

  if (target.status === "cancelled") {
    return {
      quoted: false,
      alreadyCancelled: true,
      bookingReferencePNR: target.bookingReferencePNR,
      error: `Booking ${target.bookingReferencePNR} is already cancelled.`,
    };
  }

  try {
    const quote = await createCancellation(target.duffelOrderId);
    session.cancellationQuotedThisTurn = true;
    return {
      quoted: true,
      cancellationId: quote.id,
      bookingReferencePNR: target.bookingReferencePNR,
      duffelOrderId: target.duffelOrderId,
      airlineName: target.flight.airlineName,
      flightNumber: target.flight.flightNumber,
      route: `${target.flight.originIata} -> ${target.flight.destinationIata}`,
      departureTime: target.flight.departureTime,
      totalPaid: target.totalPaid,
      currency: target.currency,
      refundAmount: quote.refund_amount ?? "0.00",
      refundCurrency: quote.refund_currency ?? target.currency,
      refundTo: quote.refund_to ?? "original_form_of_payment",
      expiresAt: quote.expires_at ?? null,
      message:
        "NOT CANCELLED YET. Show the exact PNR and refundAmount to the traveler and ask for explicit confirmation before calling confirm_order_cancellation on their next reply.",
    };
  } catch (err) {
    const info = getDuffelErrorInfo(err);
    return {
      quoted: false,
      bookingReferencePNR: target.bookingReferencePNR,
      error: `Duffel could not generate a cancellation quote for ${target.bookingReferencePNR}: ${info.message}`,
    };
  }
}

export async function executeConfirmOrderCancellation(
  input: { cancellationId: string | null; bookingReferencePNR: string | null },
  session: BookingAgentContext | undefined,
  deps: BookingToolDeps = defaultDeps
) {
  if (!session?.phoneNumber) {
    return { cancelled: false, error: "Active session is required." };
  }

  // Hard Safety Guard 1: Never quote and confirm in the same turn without showing the refund amount first
  if (session.cancellationQuotedThisTurn) {
    return {
      cancelled: false,
      error:
        "Show the cancellation refund quote first and wait for the traveler's explicit confirmation on their next message.",
    };
  }

  // Hard Safety Guard 2: Latest message from the traveler must clearly confirm cancellation
  const latestMessage = session.userMessages?.[0] ?? "";
  if (!EXPLICIT_CANCEL_CONFIRM_PATTERN.test(latestMessage)) {
    return {
      cancelled: false,
      error:
        "Explicit confirmation from the traveler (e.g. 'yes, cancel it' / 'نعم، ألغِ الحجز') is required before cancelling.",
    };
  }

  const fetchOrders = deps.getBookedOrdersByPhone ?? defaultDeps.getBookedOrdersByPhone!;
  const listCancellations =
    deps.listDuffelOrderCancellations ?? defaultDeps.listDuffelOrderCancellations!;
  const confirmCancellation =
    deps.confirmDuffelOrderCancellation ?? defaultDeps.confirmDuffelOrderCancellation!;
  const updateStatus =
    deps.updateBookedOrderStatus ?? defaultDeps.updateBookedOrderStatus!;

  const pnr = input.bookingReferencePNR?.trim().toUpperCase() || null;
  const orders = await fetchOrders(session.phoneNumber, 10);
  const target = pnr
    ? orders.find((o) => o.bookingReferencePNR.toUpperCase() === pnr)
    : orders.find((o) => o.status === "confirmed");

  if (!target) {
    return {
      cancelled: false,
      error: pnr
        ? `Booking ${pnr} was not found for this traveler.`
        : "No active confirmed booking was found to cancel.",
    };
  }

  if (target.status === "cancelled") {
    return {
      cancelled: false,
      alreadyCancelled: true,
      bookingReferencePNR: target.bookingReferencePNR,
      error: `Booking ${target.bookingReferencePNR} is already cancelled.`,
    };
  }

  // Look up the real live pending Duffel cancellation quote directly from Duffel
  // so stateless serverless turns never depend on the LLM memorizing an ore_... ID.
  let resolvedCancellationId: string | null = null;
  try {
    const existingQuotes = await listCancellations(target.duffelOrderId);
    const now = deps.nowMs();
    const pending = existingQuotes.find((q) => {
      if (q.confirmed_at) return false;
      if (q.expires_at && Number.isFinite(Date.parse(q.expires_at))) {
        return Date.parse(q.expires_at) > now;
      }
      return true;
    });
    if (pending) {
      resolvedCancellationId = pending.id;
    }
  } catch {
    // Fall back to explicit cancellationId if provided
  }

  if (!resolvedCancellationId && input.cancellationId?.trim().startsWith("ore_")) {
    resolvedCancellationId = input.cancellationId.trim();
  }

  if (!resolvedCancellationId) {
    return {
      cancelled: false,
      expired: true,
      bookingReferencePNR: target.bookingReferencePNR,
      error:
        "No active pending cancellation quote was found on Duffel (it may have expired). Call request_order_cancellation to generate a fresh quote first.",
    };
  }

  try {
    const confirmed = await confirmCancellation(resolvedCancellationId);
    await updateStatus(target.id, "cancelled");
    return {
      cancelled: true,
      bookingReferencePNR: target.bookingReferencePNR,
      duffelOrderId: target.duffelOrderId,
      cancellationId: confirmed.id,
      refundAmount: confirmed.refund_amount ?? "0.00",
      refundCurrency: confirmed.refund_currency ?? target.currency,
      confirmedAt: confirmed.confirmed_at ?? new Date(deps.nowMs()).toISOString(),
    };
  } catch (err) {
    const info = getDuffelErrorInfo(err);
    return {
      cancelled: false,
      bookingReferencePNR: target.bookingReferencePNR,
      error: `Duffel cancellation failed: ${info.message}`,
    };
  }
}

/**
 * Factory allowing dependency injection in automated unit/eval tests while exporting
 * default production tool instances for Agent 2.
 */
export function createBookingTools(deps: BookingToolDeps = defaultDeps) {
  const getOfferDetailsTool = tool({
    name: "get_offer_details",
    description:
      "Verify live Duffel offer validity/expiration, exact airline refund/change rules, True-Cost breakdown, and traveler profile readiness before generating a checkout link.",
    parameters: getOfferDetailsParams,
    execute: async (input, runContext?: RunContext<BookingAgentContext>) =>
      executeGetOfferDetails(input, runContext?.context, deps),
  });

  const createCheckoutLinkTool = tool({
    name: "create_checkout_link",
    description:
      "Create a time-limited, 1-tap Confirm & Pay checkout URL in Supabase for a verified, non-expired flight offer. Does NOT book or charge the flight.",
    parameters: createCheckoutLinkParams,
    execute: async (input, runContext?: RunContext<BookingAgentContext>) =>
      executeCreateCheckoutLink(input, runContext?.context, deps),
  });

  const saveTravelerDetailsTool = tool({
    name: "save_traveler_details",
    description:
      "Save the traveler's own passenger details, or correct a saved one they say is wrong. Only use values from their messages. When correcting, pass only the corrected values and null for the rest.",
    parameters: saveTravelerDetailsParams,
    execute: async (input, runContext?: RunContext<BookingAgentContext>) =>
      executeSaveTravelerDetails(input, runContext?.context, deps),
  });

  const returnToSearchTool = tool({
    name: "return_to_search",
    description:
      "Hand the traveler's message to the search agent when they want different flights: another route, date, cabin, number of bags, time, or a cheaper option.",
    parameters: z.object({}),
    execute: async (_input, runContext?: RunContext<BookingAgentContext>) => {
      if (runContext) runContext.context.returnToSearch = true;
      return "Handed over to the search agent.";
    },
  });

  const getMyBookingsTool = tool({
    name: "get_my_bookings",
    description:
      "Retrieve the current traveler's confirmed and past flight bookings (PNR, flight details, total paid, status, and airline refund/change rules) from Supabase. Also checks whether an interrupted payment produced a ticket.",
    parameters: z.object({}),
    execute: async (_input, runContext?: RunContext<BookingAgentContext>) =>
      executeGetMyBookings(runContext?.context, deps),
  });

  const requestOrderCancellationTool = tool({
    name: "request_order_cancellation",
    description:
      "Request a live Duffel cancellation refund quote for one of the traveler's confirmed bookings. Does NOT cancel the ticket yet; always show the quote and wait for explicit confirmation.",
    parameters: requestOrderCancellationParams,
    execute: async (input, runContext?: RunContext<BookingAgentContext>) =>
      executeRequestOrderCancellation(input, runContext?.context, deps),
  });

  const confirmOrderCancellationTool = tool({
    name: "confirm_order_cancellation",
    description:
      "Confirm and finalize a pending Duffel order cancellation ONLY after the traveler has seen the refund quote and explicitly replied yes to cancel.",
    parameters: confirmOrderCancellationParams,
    execute: async (input, runContext?: RunContext<BookingAgentContext>) =>
      executeConfirmOrderCancellation(input, runContext?.context, deps),
  });

  return {
    getOfferDetailsTool,
    createCheckoutLinkTool,
    saveTravelerDetailsTool,
    returnToSearchTool,
    getMyBookingsTool,
    requestOrderCancellationTool,
    confirmOrderCancellationTool,
  };
}

const defaultTools = createBookingTools(defaultDeps);
export const getOfferDetailsTool = defaultTools.getOfferDetailsTool;
export const createCheckoutLinkTool = defaultTools.createCheckoutLinkTool;
export const saveTravelerDetailsTool = defaultTools.saveTravelerDetailsTool;
export const returnToSearchTool = defaultTools.returnToSearchTool;
export const getMyBookingsTool = defaultTools.getMyBookingsTool;
export const requestOrderCancellationTool = defaultTools.requestOrderCancellationTool;
export const confirmOrderCancellationTool = defaultTools.confirmOrderCancellationTool;
