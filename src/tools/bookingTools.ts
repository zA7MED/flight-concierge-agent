// src/tools/bookingTools.ts
import crypto from "node:crypto";
import { tool, type RunContext } from "@openai/agents";
import { z } from "zod";
import { getDuffelOfferById } from "../config/duffel.js";
import {
  createCheckoutSession,
  getSavedProfileByPhone,
  upsertSession,
} from "../config/supabase.js";
import type {
  AgentSessionState,
  CheckoutSession,
  RankedFlight,
  SavedProfile,
} from "../types.js";

/**
 * HARD SAFETY WALL:
 * Agent 2 ONLY has access to these read/staging tools.
 * Neither Agent 1 nor Agent 2 may ever hold a create_order / confirm_booking tool.
 */
export const BOOKING_AGENT_TOOL_NAMES = [
  "get_offer_details",
  "create_checkout_link",
] as const;

const CHECKOUT_LINK_TTL_MS = 15 * 60 * 1000;

export interface DuffelOfferLike {
  id: string;
  expires_at: string;
  total_amount: string;
  total_currency: string;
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
  available_services?: Array<{
    id: string;
    type: string;
    total_amount: string;
    total_currency: string;
    metadata?: { type?: string };
  }>;
}

export interface BookingToolDeps {
  getDuffelOfferById: (offerId: string) => Promise<DuffelOfferLike>;
  getSavedProfileByPhone: (phoneNumber: string) => Promise<SavedProfile | null>;
  createCheckoutSession: (checkout: CheckoutSession) => Promise<CheckoutSession>;
  upsertSession: (session: AgentSessionState) => Promise<AgentSessionState>;
  nowMs: () => number;
  getBaseUrl: () => string;
}

const defaultDeps: BookingToolDeps = {
  getDuffelOfferById: async (offerId: string) =>
    (await getDuffelOfferById(offerId)) as unknown as DuffelOfferLike,
  getSavedProfileByPhone,
  createCheckoutSession,
  upsertSession,
  nowMs: () => Date.now(),
  getBaseUrl: () =>
    (process.env.BASE_URL?.trim() || "http://localhost:3000").replace(/\/+$/, ""),
};

function isDuffelExpiredError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const status = (err as { meta?: { status?: number }; status?: number })?.meta?.status ??
    (err as { status?: number })?.status;
  if (status === 404 || status === 410) {
    return true;
  }
  return /expired|no longer available|not found|offer_no_longer_available/i.test(
    message
  );
}

/**
 * Validates that a SavedProfile has the minimum fields required by Duffel POST /air/orders.
 */
export function getMissingPassengerFields(
  profile: SavedProfile | null,
  passportRequired: boolean = false
): string[] {
  if (!profile) {
    return ["savedProfile (full name, date of birth, email)"];
  }

  const missing: string[] = [];
  if (!profile.givenName?.trim()) missing.push("givenName");
  if (!profile.familyName?.trim()) missing.push("familyName");
  if (!profile.dateOfBirth?.trim()) missing.push("dateOfBirth");
  if (!profile.email?.trim()) missing.push("email");

  if (passportRequired) {
    if (!profile.passportNumber?.trim()) missing.push("passportNumber");
    if (!profile.passportExpiry?.trim()) missing.push("passportExpiry");
    if (!profile.nationality?.trim()) missing.push("nationality");
  }

  return missing;
}

function resolveSelectedFlight(
  session: AgentSessionState | undefined,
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
  extraCheckedBagAvailable?: boolean;
  fareRules?: DetailedFareRules;
  traveler?: {
    profileId: string;
    fullName: string;
    email: string;
    hasPassportOnFile: boolean;
  } | null;
  passportRequired?: boolean;
  missingPassengerFields?: string[];
  message?: string;
  error?: string;
}

export interface CreateCheckoutLinkResult {
  created: boolean;
  expired?: boolean;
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
  error?: string;
}

export async function executeGetOfferDetails(
  input: { offerId: string | null; optionRank: number | null },
  session: AgentSessionState | undefined,
  deps: BookingToolDeps = defaultDeps
): Promise<GetOfferDetailsResult> {
  const selected = resolveSelectedFlight(session, input.offerId, input.optionRank);
  const targetOfferId = selected?.offerId ?? input.offerId?.trim() ?? null;

  if (!targetOfferId || !selected) {
    return {
      valid: false,
      expired: false,
      readyForCheckout: false,
      error:
        "No matching flight option found in the current session. Please ask the traveler to search for flights first or specify Option 1 or Option 2.",
    };
  }

  const now = deps.nowMs();
  const cachedExpiresMs = Date.parse(selected.offerExpiresAt);
  if (Number.isFinite(cachedExpiresMs) && cachedExpiresMs <= now) {
    return {
      valid: false,
      expired: true,
      readyForCheckout: false,
      offerId: targetOfferId,
      flightSummary: selected,
      message:
        "This flight offer has expired. Do NOT create a checkout link; ask the traveler if they would like a fresh search for the same route.",
    };
  }

  let liveOffer: DuffelOfferLike | null = null;
  try {
    liveOffer = await deps.getDuffelOfferById(targetOfferId);
  } catch (err) {
    if (isDuffelExpiredError(err)) {
      return {
        valid: false,
        expired: true,
        readyForCheckout: false,
        offerId: targetOfferId,
        flightSummary: selected,
        message:
          "Duffel confirmed this flight offer has expired or is no longer available. Do NOT create a checkout link; offer to run a fresh flight search.",
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      expired: false,
      readyForCheckout: false,
      offerId: targetOfferId,
      error: `Failed to verify live Duffel offer: ${message}`,
    };
  }

  const liveExpiresMs = Date.parse(liveOffer.expires_at);
  if (Number.isFinite(liveExpiresMs) && liveExpiresMs <= now) {
    return {
      valid: false,
      expired: true,
      readyForCheckout: false,
      offerId: targetOfferId,
      flightSummary: selected,
      message:
        "This flight offer just expired on Duffel. Do NOT create a checkout link; offer to refresh live fares.",
    };
  }

  const detailedFareRules = buildDetailedFareRules(selected, liveOffer);
  selected.offerExpiresAt = liveOffer.expires_at;
  selected.fareRules = {
    refundable: detailedFareRules.refundable,
    changeable: detailedFareRules.changeable,
    changePenaltySummary: detailedFareRules.changePenaltySummary,
  };

  const profile = await resolveProfile(session, deps);
  const passportRequired = Boolean(liveOffer.passenger_identity_documents_required);
  const missingPassengerFields = getMissingPassengerFields(
    profile,
    passportRequired
  );

  const requestedBags =
    session?.lastSearchCriteria?.checkedBags ??
    profile?.defaultCheckedBags ??
    selected.checkedBagsIncluded;

  const extraCheckedBagService = liveOffer.available_services?.find(
    (s) => s.type === "baggage" && s.metadata?.type === "checked"
  );

  return {
    valid: true,
    expired: false,
    readyForCheckout: missingPassengerFields.length === 0,
    offerId: selected.offerId,
    rank: selected.rank,
    offerExpiresAt: liveOffer.expires_at,
    flightSummary: selected,
    trueCost: selected.trueCost,
    requestedCheckedBags: requestedBags,
    extraCheckedBagAvailable: Boolean(extraCheckedBagService),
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
    ...(missingPassengerFields.length > 0
      ? {
          message:
            "Traveler profile is incomplete. Do NOT create a checkout link yet; ask only for the missing passenger details.",
        }
      : {}),
  };
}

export async function executeCreateCheckoutLink(
  input: { offerId: string },
  session: AgentSessionState | undefined,
  deps: BookingToolDeps = defaultDeps
): Promise<CreateCheckoutLinkResult> {
  if (!session) {
    return {
      created: false,
      error: "Active session context is required to create a checkout link.",
    };
  }

  const targetOfferId = input.offerId.trim();
  const selected = session.lastRankedFlights.find(
    (f) => f.offerId === targetOfferId
  );

  if (!selected) {
    return {
      created: false,
      error:
        "Selected offerId was not found in the current session's ranked flights. Verify the offer first with get_offer_details.",
    };
  }

  const now = deps.nowMs();
  const cachedExpiresMs = Date.parse(selected.offerExpiresAt);
  if (Number.isFinite(cachedExpiresMs) && cachedExpiresMs <= now) {
    return {
      created: false,
      expired: true,
      error:
        "Cannot create checkout link because the flight offer has expired. Ask the traveler to run a fresh search.",
    };
  }

  // Re-verify live Duffel validity before generating a checkout URL
  let liveOffer: DuffelOfferLike;
  try {
    liveOffer = await deps.getDuffelOfferById(targetOfferId);
  } catch (err) {
    if (isDuffelExpiredError(err)) {
      return {
        created: false,
        expired: true,
        error:
          "Cannot create checkout link because the Duffel offer has expired. Offer to refresh live fares.",
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      created: false,
      error: `Unable to verify live offer before checkout link generation: ${message}`,
    };
  }

  const liveExpiresMs = Date.parse(liveOffer.expires_at);
  if (Number.isFinite(liveExpiresMs) && liveExpiresMs <= now) {
    return {
      created: false,
      expired: true,
      error:
        "Cannot create checkout link because the live Duffel offer has expired.",
    };
  }

  const profile = await resolveProfile(session, deps);
  const passportRequired = Boolean(liveOffer.passenger_identity_documents_required);
  const missingFields = getMissingPassengerFields(profile, passportRequired);
  if (!profile || missingFields.length > 0) {
    return {
      created: false,
      missingPassengerFields: missingFields,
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
  const snapshotFlight: RankedFlight = {
    ...selected,
    offerExpiresAt: liveOffer.expires_at,
    fareRules: {
      refundable: detailedFareRules.refundable,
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
});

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
    execute: async (input, runContext?: RunContext<AgentSessionState>) =>
      executeGetOfferDetails(input, runContext?.context, deps),
  });

  const createCheckoutLinkTool = tool({
    name: "create_checkout_link",
    description:
      "Create a time-limited, 1-tap Confirm & Pay checkout URL in Supabase for a verified, non-expired flight offer. Does NOT book or charge the flight.",
    parameters: createCheckoutLinkParams,
    execute: async (input, runContext?: RunContext<AgentSessionState>) =>
      executeCreateCheckoutLink(input, runContext?.context, deps),
  });

  return { getOfferDetailsTool, createCheckoutLinkTool };
}

const defaultTools = createBookingTools(defaultDeps);
export const getOfferDetailsTool = defaultTools.getOfferDetailsTool;
export const createCheckoutLinkTool = defaultTools.createCheckoutLinkTool;
