import "dotenv/config";
import crypto from "node:crypto";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import OpenAI from "openai";
import { getDuffelClient } from "./src/config/duffel.js";
import {
  GEMINI_OPENAI_BASE_URL,
  getGeminiModelCandidates,
} from "./src/config/llm.js";
import {
  getBookedOrderById,
  getSavedProfileByPhone,
  getSupabaseClient,
  inferGenderFromTitle,
} from "./src/config/supabase.js";
import {
  parseIsoDurationToMinutes,
  type RankableOffer,
} from "./src/services/trueCostRanker.js";
import type {
  BookedOrder,
  CabinClass,
  SavedProfile,
  SupportedLanguage,
} from "./src/types.js";

// ---------------------------------------------------------------------------
// Constants & SLA Budgets (NFR-2.4: < 10s P95 End-to-End)
// ---------------------------------------------------------------------------
const MINOR_DELAY_THRESHOLD_MINS = 120;
const ARRIVAL_DELAY_HOURLY_USD = 50;
const EXTRA_STOP_PENALTY_USD = 75;
const CABIN_DOWNGRADE_PENALTY_PER_TIER_USD = 150;

const DUFFEL_SEARCH_TIMEOUT_MS = 5500;
const DUFFEL_OFFER_GET_TIMEOUT_MS = 3500;
const DUFFEL_ORDER_CREATE_TIMEOUT_MS = 20000;
const GEMINI_CALL_TIMEOUT_MS = 3200;
const SLA_TARGET_MS = 10_000;

const CABIN_RANK: Record<CabinClass, number> = {
  economy: 1,
  premium_economy: 2,
  business: 3,
  first: 4,
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type DisruptionStatus = "DELAYED" | "CANCELLED" | "MISSED_CONNECTION";
export type RecoveryCategory =
  | "Fastest Arrival"
  | "Best Value"
  | "Most Convenient";
export type RecoveryStatus =
  | "monitoring"
  | "options_presented"
  | "rebooked"
  | "no_alternatives"
  | "escalation_required"
  | "failed";

export interface TriggerDisruptionInput {
  orderId?: string;
  duffelOrderId?: string;
  originalPnr?: string;
  flightNumber?: string;
  route?: string;
  originIata?: string;
  destinationIata?: string;
  departureDate?: string;
  scheduledArrivalTime?: string;
  status?: string;
  disruptionType?: string;
  delayMinutes?: number;
  passengerName?: string;
  phoneNumber?: string;
  passengerCount?: number;
  cabinClass?: CabinClass;
  originalFare?: number;
  originalCurrency?: string;
  originalStops?: number;
  originalAirlineIata?: string;
  language?: SupportedLanguage;
  simulateZeroAlternatives?: boolean;
}

export interface NormalizedDisruptionContext {
  disruptionEventId: string;
  orderId: string | null;
  duffelOrderId: string | null;
  originalPnr: string | null;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  departureDate: string;
  scheduledArrivalTime: string | null;
  status: DisruptionStatus;
  delayMinutes: number;
  passengerName: string;
  phoneNumber: string | null;
  passengerCount: number;
  cabinClass: CabinClass;
  originalFare: number;
  originalCurrency: string;
  originalStops: number;
  originalAirlineIata: string;
  language: SupportedLanguage;
  simulateZeroAlternatives: boolean;
  savedProfile: SavedProfile | null;
}

export interface TrueCostRecoveryBreakdown {
  originalFare: number;
  offerFare: number;
  currency: string;
  fareDifference: number;
  rawFareDifference: number;
  arrivalDelayHours: number;
  arrivalDelayCost: number;
  extraStops: number;
  extraStopsCost: number;
  cabinDowngradePenalty: number;
  totalTrueCost: number;
  rankScore: number;
}

export interface RecoveryOption {
  rank: 1 | 2 | 3;
  category: RecoveryCategory;
  id: string;
  offerId: string;
  offerExpiresAt: string;
  airline: string;
  airlineIata: string;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  departure: string;
  arrival: string;
  departureIso: string;
  arrivalIso: string;
  durationMinutes: number;
  stops: number;
  cabinClass: CabinClass;
  baggageIncluded: string;
  passengerCount: number;
  fareTotal: number;
  currency: string;
  trueCost: number;
  costBreakdown: TrueCostRecoveryBreakdown;
  tag: string;
  aiRationale: string;
  fareRules: {
    refundable: boolean;
    changeable: boolean;
    changePenaltySummary: string;
  };
}

export interface DisruptionPipelineResult {
  disruptionEventId: string;
  actionRequired: boolean;
  severity: "minor" | "major";
  recoveryStatus: RecoveryStatus;
  context: {
    flightNumber: string;
    originIata: string;
    destinationIata: string;
    departureDate: string;
    status: DisruptionStatus;
    delayMinutes: number;
    passengerName: string;
    passengerCount: number;
    cabinClass: CabinClass;
    originalFare: number;
    originalCurrency: string;
  };
  options: RecoveryOption[];
  aiAlert: string | null;
  aiReasoningSummary: string | null;
  aiModelUsed: string | null;
  escalationGuidance: {
    reason: string;
    recommendedAction: string;
    humanHandoffRequired: boolean;
  } | null;
  supabasePersisted: boolean;
  supabaseWarning: string | null;
  latencyMs: number;
  slaPassed: boolean;
  logs: string[];
}

export interface ConfirmRebookingInput {
  disruptionEventId: string;
  offerId: string;
  simulateExpiredOffer?: boolean;
  passengers?: Array<{
    title?: "mr" | "ms" | "mrs" | "miss";
    givenName?: string;
    familyName?: string;
    dateOfBirth?: string;
    gender?: "m" | "f";
    email?: string;
    phoneNumber?: string;
    passportNumber?: string;
    passportExpiry?: string;
    nationality?: string;
  }>;
}

export interface ConfirmRebookingResult {
  success: boolean;
  code:
  | "REBOOKED"
  | "REBOOKED_AFTER_REFRESH"
  | "OFFER_EXPIRED_NO_REPLACEMENT"
  | "PASSENGER_COUNT_MISMATCH"
  | "DISRUPTION_NOT_FOUND"
  | "DUFFEL_ORDER_FAILED";
  rebookingId: string;
  disruptionEventId: string;
  duffelOrderId: string | null;
  newPnr: string | null;
  airline: string | null;
  flightNumber: string | null;
  originIata: string | null;
  destinationIata: string | null;
  departureIso: string | null;
  arrivalIso: string | null;
  passengerCount: number;
  totalPaid: number | null;
  currency: string | null;
  expiredRefreshed: boolean;
  originalOfferId: string;
  executedOfferId: string | null;
  message: string;
  supabasePersisted: boolean;
  supabaseWarning: string | null;
  latencyMs: number;
  logs: string[];
}

interface StoredDisruptionRecord {
  context: NormalizedDisruptionContext;
  options: RecoveryOption[];
  recoveryStatus: RecoveryStatus;
  aiAlert: string | null;
  aiReasoningSummary: string | null;
  aiModelUsed: string | null;
  escalationReason: string | null;
  logs: string[];
  latencyMs: number;
  createdAt: string;
}

// Auxiliary in-memory store used only if Supabase migration has not yet been applied
const memoryDisruptionStore = new Map<string, StoredDisruptionRecord>();

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function logStep(logs: string[], startMs: number, message: string): void {
  logs.push(`[${Date.now() - startMs}ms] ${message}`);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function addDaysIsoDate(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function defaultSearchDate(): string {
  // Use tomorrow UTC by default for standalone simulator runs so Sandbox carriers
  // always have full-day schedules regardless of local clock time.
  return addDaysIsoDate(new Date().toISOString().slice(0, 10), 1);
}

function parseRouteIatas(route?: string): {
  originIata: string | null;
  destinationIata: string | null;
} {
  if (!route) {
    return { originIata: null, destinationIata: null };
  }
  const matches = route.toUpperCase().match(/\b[A-Z]{3}\b/g);
  if (matches && matches.length >= 2) {
    return { originIata: matches[0], destinationIata: matches[1] };
  }
  return { originIata: null, destinationIata: null };
}

function normalizeStatus(
  status?: string,
  disruptionType?: string
): DisruptionStatus {
  const raw = (status || disruptionType || "DELAYED").trim().toUpperCase();
  if (raw === "CANCELLED" || raw === "CANCELLATION" || raw === "CANCEL") {
    return "CANCELLED";
  }
  if (
    raw === "MISSED_CONNECTION" ||
    raw === "MISSED CONNECTION" ||
    raw === "MISSED"
  ) {
    return "MISSED_CONNECTION";
  }
  return "DELAYED";
}

function normalizeCabinClass(value?: string): CabinClass {
  const v = (value || "economy").trim().toLowerCase();
  if (
    v === "economy" ||
    v === "premium_economy" ||
    v === "business" ||
    v === "first"
  ) {
    return v;
  }
  return "economy";
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function formatDuffelError(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const maybeDuffel = err as {
      errors?: Array<{ title?: string; message?: string; code?: string }>;
      message?: string;
    };
    if (Array.isArray(maybeDuffel.errors) && maybeDuffel.errors.length > 0) {
      return maybeDuffel.errors
        .map((e) => `${e.code ?? "duffel_error"}: ${e.message ?? e.title ?? ""}`)
        .join("; ");
    }
    if (maybeDuffel.message) {
      return maybeDuffel.message;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

function isOfferExpiredError(err: unknown): boolean {
  const msg = formatDuffelError(err).toLowerCase();
  return (
    msg.includes("expired") ||
    msg.includes("no longer available") ||
    msg.includes("offer_not_found") ||
    msg.includes("not_found") ||
    msg.includes("404") ||
    msg.includes("410")
  );
}

function extractJsonObject<T>(rawText: string): T | null {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) {
      return null;
    }
    try {
      return JSON.parse(match[0]) as T;
    } catch {
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// Context Resolution (Read-only lookup on orders/profiles if available)
// ---------------------------------------------------------------------------
async function resolveDisruptionContext(
  input: TriggerDisruptionInput,
  logs: string[],
  startMs: number
): Promise<NormalizedDisruptionContext> {
  let existingOrder: BookedOrder | null = null;
  if (input.orderId?.trim()) {
    try {
      existingOrder = await withTimeout(
        getBookedOrderById(input.orderId.trim()),
        1500,
        "Supabase order lookup"
      );
      if (existingOrder) {
        logStep(
          logs,
          startMs,
          `📄 Loaded order ${existingOrder.id} (PNR ${existingOrder.bookingReferencePNR}) from Supabase.`
        );
      }
    } catch (err) {
      logStep(
        logs,
        startMs,
        `⚠️ Order lookup skipped (${err instanceof Error ? err.message : String(err)}).`
      );
    }
  }

  let savedProfile: SavedProfile | null = existingOrder?.passenger ?? null;
  const phoneToLookup =
    input.phoneNumber?.trim() || existingOrder?.phoneNumber || null;

  if (!savedProfile && phoneToLookup) {
    try {
      savedProfile = await withTimeout(
        getSavedProfileByPhone(phoneToLookup),
        1200,
        "Supabase profile lookup"
      );
    } catch {
      // Non-fatal; fallback profile will be used if needed on rebook
    }
  }

  const parsedRoute = parseRouteIatas(input.route);
  const originIata = (
    input.originIata ||
    parsedRoute.originIata ||
    existingOrder?.flight.originIata ||
    "CAI"
  )
    .trim()
    .toUpperCase();

  const destinationIata = (
    input.destinationIata ||
    parsedRoute.destinationIata ||
    existingOrder?.flight.destinationIata ||
    "DXB"
  )
    .trim()
    .toUpperCase();

  const flightNumber = (
    input.flightNumber ||
    existingOrder?.flight.flightNumber ||
    "EK 924"
  ).trim();

  const inferredAirline =
    flightNumber.replace(/\s+/g, "").match(/^[A-Z0-9]{2}/i)?.[0]?.toUpperCase() ||
    existingOrder?.flight.airlineIata ||
    "EK";

  const departureDateRaw =
    input.departureDate?.trim() ||
    existingOrder?.flight.departureTime?.slice(0, 10) ||
    defaultSearchDate();

  const todayUtc = new Date().toISOString().slice(0, 10);
  const departureDate =
    departureDateRaw < todayUtc ? defaultSearchDate() : departureDateRaw;

  const status = normalizeStatus(input.status, input.disruptionType);
  const delayMinutes = Math.max(
    0,
    Math.round(Number(input.delayMinutes ?? (status === "CANCELLED" ? 0 : 0)))
  );

  const passengerCount = Math.max(
    1,
    Math.min(9, Math.round(Number(input.passengerCount ?? 1)))
  );

  const cabinClass = normalizeCabinClass(input.cabinClass);
  const originalFare = round2(
    Math.max(
      0,
      Number(
        input.originalFare ??
        existingOrder?.totalPaid ??
        existingOrder?.flight.trueCost.totalTrueCost ??
        250
      )
    )
  );
  const originalCurrency = (
    input.originalCurrency ||
    existingOrder?.currency ||
    "USD"
  ).toUpperCase();

  const passengerName =
    input.passengerName?.trim() ||
    (savedProfile
      ? `${savedProfile.givenName} ${savedProfile.familyName}`
      : "Ahmed");

  const language: SupportedLanguage =
    input.language ?? savedProfile?.preferredLanguage ?? "en";

  return {
    disruptionEventId: `disr_${crypto.randomUUID().slice(0, 12)}`,
    orderId: input.orderId?.trim() || existingOrder?.id || null,
    duffelOrderId:
      input.duffelOrderId?.trim() || existingOrder?.duffelOrderId || null,
    originalPnr:
      input.originalPnr?.trim() || existingOrder?.bookingReferencePNR || null,
    flightNumber,
    originIata,
    destinationIata,
    departureDate,
    scheduledArrivalTime:
      input.scheduledArrivalTime || existingOrder?.flight.arrivalTime || null,
    status,
    delayMinutes,
    passengerName,
    phoneNumber: phoneToLookup,
    passengerCount,
    cabinClass,
    originalFare,
    originalCurrency,
    originalStops: Math.max(
      0,
      Number(input.originalStops ?? existingOrder?.flight.stops ?? 0)
    ),
    originalAirlineIata: (
      input.originalAirlineIata || inferredAirline
    ).toUpperCase(),
    language,
    simulateZeroAlternatives: Boolean(input.simulateZeroAlternatives),
    savedProfile,
  };
}

// ---------------------------------------------------------------------------
// Duffel Search (FR-4.2 & FR-4.3 Group Integrity)
// ---------------------------------------------------------------------------
async function searchDuffelReplacementOffers(
  originIata: string,
  destinationIata: string,
  departureDate: string,
  passengerCount: number,
  cabinClass: CabinClass
): Promise<{ offerRequestId: string; offers: RankableOffer[] }> {
  const duffel = getDuffelClient();
  const passengers = Array.from({ length: passengerCount }, () => ({
    type: "adult" as const,
  }));

  const response = await withTimeout(
    duffel.offerRequests.create({
      slices: [
        {
          origin: originIata,
          destination: destinationIata,
          departure_date: departureDate,
          arrival_time: null,
          departure_time: null,
        },
      ],
      passengers,
      cabin_class: cabinClass,
      return_offers: true,
    }),
    DUFFEL_SEARCH_TIMEOUT_MS,
    "Duffel offerRequests.create"
  );

  return {
    offerRequestId: response.data.id,
    offers: response.data.offers ?? [],
  };
}

// ---------------------------------------------------------------------------
// Deterministic True-Cost Recovery Scoring & Top-3 Selection (FR-4.2)
// Formula: True-Cost = ΔFare + (Arrival Delay Hours × $50) + (Extra Stops × $75) + Cabin Downgrade Penalty
// ---------------------------------------------------------------------------
interface ScoredCandidate {
  offer: RankableOffer;
  airline: string;
  airlineIata: string;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  departureIso: string;
  arrivalIso: string;
  arrivalMs: number;
  durationMinutes: number;
  stops: number;
  offerCabin: CabinClass;
  baggageIncluded: string;
  fareTotal: number;
  currency: string;
  costBreakdown: TrueCostRecoveryBreakdown;
  convenienceScore: number;
  fareRules: RecoveryOption["fareRules"];
}

function getIncludedCheckedBagsCount(offer: RankableOffer): number {
  let minIncluded = Infinity;
  for (const slice of offer.slices) {
    for (const seg of slice.segments) {
      for (const pax of seg.passengers) {
        const qty = (pax.baggages ?? [])
          .filter((b) => b.type === "checked")
          .reduce((sum, b) => sum + b.quantity, 0);
        if (qty < minIncluded) {
          minIncluded = qty;
        }
      }
    }
  }
  return Number.isFinite(minIncluded) ? minIncluded : 0;
}

const RECOVERY_WINDOW_HOURS = 36;

function isFreshDuffelOffer(
  offer: RankableOffer,
  passengerCount: number
): boolean {
  if (offer.partial) return false;
  if (offer.slices.length === 0 || offer.slices[0].segments.length === 0) {
    return false;
  }
  if (offer.passengers.length !== passengerCount) {
    return false;
  }
  // Compare expires_at against Duffel's own server created_at to avoid local clock skew
  const expiresMs = Date.parse(offer.expires_at);
  const createdMs = Date.parse(offer.created_at);
  if (
    Number.isFinite(expiresMs) &&
    Number.isFinite(createdMs) &&
    expiresMs <= createdMs
  ) {
    return false;
  }
  return true;
}

function isOfferWithinRecoveryWindow(
  offer: RankableOffer,
  departureDate: string
): boolean {
  const firstSlice = offer.slices[0];
  if (!firstSlice || firstSlice.segments.length === 0) {
    return false;
  }
  const firstSeg = firstSlice.segments[0];
  const lastSeg = firstSlice.segments[firstSlice.segments.length - 1];
  const windowStartMs = Date.parse(`${departureDate}T00:00:00.000Z`);
  if (!Number.isFinite(windowStartMs)) {
    return true;
  }
  const windowEndMs = windowStartMs + RECOVERY_WINDOW_HOURS * 3_600_000;
  const departMs = Date.parse(firstSeg.departing_at);
  const arriveMs = Date.parse(lastSeg.arriving_at);

  // Measure recovery window relative to disrupted flight's departureDate rather than Date.now()
  if (Number.isFinite(departMs) && departMs < windowStartMs - 6 * 3_600_000) {
    return false;
  }
  if (Number.isFinite(arriveMs) && arriveMs > windowEndMs) {
    return false;
  }
  return true;
}

function scoreAndSelectTop3Offers(
  rawOffers: RankableOffer[],
  ctx: NormalizedDisruptionContext
): RecoveryOption[] {
  const freshOffers = rawOffers.filter((offer) =>
    isFreshDuffelOffer(offer, ctx.passengerCount)
  );
  const withinWindow = freshOffers.filter((offer) =>
    isOfferWithinRecoveryWindow(offer, ctx.departureDate)
  );
  const validOffers = withinWindow.length > 0 ? withinWindow : freshOffers;

  if (validOffers.length === 0) {
    return [];
  }

  // Determine arrival baseline for Arrival Delay Hours calculation
  const scheduledArrivalMs = ctx.scheduledArrivalTime
    ? Date.parse(ctx.scheduledArrivalTime)
    : NaN;

  const arrivalTimestamps = validOffers
    .map((o) => {
      const s = o.slices[0];
      return Date.parse(s.segments[s.segments.length - 1].arriving_at);
    })
    .filter((ms) => Number.isFinite(ms));

  const earliestRecoveryArrivalMs =
    arrivalTimestamps.length > 0 ? Math.min(...arrivalTimestamps) : Date.now();

  const baselineArrivalMs = Number.isFinite(scheduledArrivalMs)
    ? scheduledArrivalMs
    : earliestRecoveryArrivalMs;

  const candidates: ScoredCandidate[] = validOffers.map((offer) => {
    const firstSlice = offer.slices[0];
    const firstSeg = firstSlice.segments[0];
    const lastSeg = firstSlice.segments[firstSlice.segments.length - 1];

    const offerFare = round2(Number(offer.total_amount));
    const rawFareDifference = round2(offerFare - ctx.originalFare);
    const fareDifference = Math.max(0, rawFareDifference);

    const arrivalMs = Date.parse(lastSeg.arriving_at);
    const arrivalDelayHours = Number.isFinite(arrivalMs)
      ? round2(Math.max(0, (arrivalMs - baselineArrivalMs) / 3_600_000))
      : 0;
    const arrivalDelayCost = round2(
      arrivalDelayHours * ARRIVAL_DELAY_HOURLY_USD
    );

    const stops = offer.slices.reduce(
      (sum, slice) => sum + Math.max(0, slice.segments.length - 1),
      0
    );
    const extraStops = Math.max(0, stops - ctx.originalStops);
    const extraStopsCost = round2(extraStops * EXTRA_STOP_PENALTY_USD);

    const offerCabin = normalizeCabinClass(
      firstSeg.passengers[0]?.cabin_class ?? ctx.cabinClass
    );
    const cabinDowngradeTiers = Math.max(
      0,
      CABIN_RANK[ctx.cabinClass] - CABIN_RANK[offerCabin]
    );
    const cabinDowngradePenalty = round2(
      cabinDowngradeTiers * CABIN_DOWNGRADE_PENALTY_PER_TIER_USD
    );

    const totalTrueCost = round2(
      fareDifference +
      arrivalDelayCost +
      extraStopsCost +
      cabinDowngradePenalty
    );

    const rankScore = round2(
      rawFareDifference +
      arrivalDelayCost +
      extraStopsCost +
      cabinDowngradePenalty
    );

    const airlineIata =
      offer.owner.iata_code ?? firstSeg.marketing_carrier.iata_code ?? "";
    const flightNumber = `${firstSeg.marketing_carrier.iata_code ?? airlineIata} ${firstSeg.marketing_carrier_flight_number}`.trim();

    const durationMinutes =
      offer.slices.reduce(
        (sum, slice) => sum + parseIsoDurationToMinutes(slice.duration),
        0
      ) ||
      Math.max(
        0,
        Math.round(
          (Date.parse(lastSeg.arriving_at) -
            Date.parse(firstSeg.departing_at)) /
          60_000
        )
      );

    const checkedBags = getIncludedCheckedBagsCount(offer);
    const baggageIncluded =
      checkedBags > 0
        ? `${checkedBags} Checked Bag${checkedBags > 1 ? "s" : ""} Included`
        : "Carry-on Included";

    const sameAirlineBonus =
      airlineIata.toUpperCase() === ctx.originalAirlineIata ? -120 : 0;
    const directBonus = stops === 0 ? -150 : 0;
    const cabinMatchBonus = cabinDowngradeTiers === 0 ? -80 : 0;
    const convenienceScore = round2(
      rankScore + directBonus + sameAirlineBonus + cabinMatchBonus
    );

    const refundAllowed =
      offer.conditions.refund_before_departure?.allowed ?? false;
    const changeCond = offer.conditions.change_before_departure;
    const changeable = changeCond?.allowed ?? false;
    const changePenaltySummary = changeable
      ? changeCond?.penalty_amount
        ? `Changeable (${changeCond.penalty_amount} ${changeCond.penalty_currency ?? offer.total_currency} fee)`
        : "Changeable (no airline fee)"
      : "Non-changeable fare";

    return {
      offer,
      airline: offer.owner.name,
      airlineIata,
      flightNumber,
      originIata: firstSeg.origin.iata_code ?? ctx.originIata,
      destinationIata: lastSeg.destination.iata_code ?? ctx.destinationIata,
      departureIso: firstSeg.departing_at,
      arrivalIso: lastSeg.arriving_at,
      arrivalMs: Number.isFinite(arrivalMs) ? arrivalMs : Number.MAX_SAFE_INTEGER,
      durationMinutes,
      stops,
      offerCabin,
      baggageIncluded,
      fareTotal: offerFare,
      currency: offer.total_currency,
      costBreakdown: {
        originalFare: ctx.originalFare,
        offerFare,
        currency: offer.total_currency,
        fareDifference,
        rawFareDifference,
        arrivalDelayHours,
        arrivalDelayCost,
        extraStops,
        extraStopsCost,
        cabinDowngradePenalty,
        totalTrueCost,
        rankScore,
      },
      convenienceScore,
      fareRules: {
        refundable: refundAllowed,
        changeable,
        changePenaltySummary,
      },
    };
  });

  // Deduplicate identical flight numbers + fares to maximize option diversity when possible
  const pickDistinct = (
    sorted: ScoredCandidate[],
    usedOfferIds: Set<string>,
    usedFlightKeys: Set<string>
  ): ScoredCandidate | undefined => {
    const uniqueFlight = sorted.find(
      (c) =>
        !usedOfferIds.has(c.offer.id) &&
        !usedFlightKeys.has(`${c.flightNumber}|${c.departureIso}`)
    );
    if (uniqueFlight) return uniqueFlight;
    return sorted.find((c) => !usedOfferIds.has(c.offer.id));
  };

  const usedOfferIds = new Set<string>();
  const usedFlightKeys = new Set<string>();
  const selected: Array<{ category: RecoveryCategory; item: ScoredCandidate }> =
    [];

  // 1. Fastest Arrival
  const byFastest = [...candidates].sort(
    (a, b) =>
      a.arrivalMs - b.arrivalMs ||
      a.costBreakdown.rankScore - b.costBreakdown.rankScore
  );
  const fastest = pickDistinct(byFastest, usedOfferIds, usedFlightKeys);
  if (fastest) {
    usedOfferIds.add(fastest.offer.id);
    usedFlightKeys.add(`${fastest.flightNumber}|${fastest.departureIso}`);
    selected.push({ category: "Fastest Arrival", item: fastest });
  }

  // 2. Best Value (Lowest True-Cost)
  const byValue = [...candidates].sort(
    (a, b) =>
      a.costBreakdown.rankScore - b.costBreakdown.rankScore ||
      a.fareTotal - b.fareTotal
  );
  const bestValue = pickDistinct(byValue, usedOfferIds, usedFlightKeys);
  if (bestValue) {
    usedOfferIds.add(bestValue.offer.id);
    usedFlightKeys.add(`${bestValue.flightNumber}|${bestValue.departureIso}`);
    selected.push({ category: "Best Value", item: bestValue });
  }

  // 3. Most Convenient (Direct / Matching Airline & Cabin)
  const byConvenient = [...candidates].sort(
    (a, b) =>
      a.convenienceScore - b.convenienceScore ||
      a.stops - b.stops ||
      a.arrivalMs - b.arrivalMs
  );
  const convenient = pickDistinct(byConvenient, usedOfferIds, usedFlightKeys);
  if (convenient) {
    usedOfferIds.add(convenient.offer.id);
    usedFlightKeys.add(`${convenient.flightNumber}|${convenient.departureIso}`);
    selected.push({ category: "Most Convenient", item: convenient });
  }

  return selected.map(({ category, item }, idx) => {
    const stopLabel =
      item.stops === 0 ? "Direct" : `${item.stops} Stop${item.stops > 1 ? "s" : ""}`;
    const tag =
      category === "Fastest Arrival"
        ? `Fastest Arrival • ${stopLabel}`
        : category === "Best Value"
          ? `Best Value • Lowest True-Cost`
          : `Most Convenient • ${item.airlineIata === ctx.originalAirlineIata
            ? "Same Airline"
            : stopLabel
          }`;

    const fallbackRationale = `${category}: ${item.airline} ${item.flightNumber} (${stopLabel}, ${item.durationMinutes}m) arrives ${formatShortTime(item.arrivalIso)} at ${item.fareTotal} ${item.currency} (True-Cost impact: $${item.costBreakdown.totalTrueCost}).`;

    return {
      rank: (idx + 1) as 1 | 2 | 3,
      category,
      id: item.offer.id,
      offerId: item.offer.id,
      offerExpiresAt: item.offer.expires_at,
      airline: item.airline,
      airlineIata: item.airlineIata,
      flightNumber: item.flightNumber,
      originIata: item.originIata,
      destinationIata: item.destinationIata,
      departure: formatShortTime(item.departureIso),
      arrival: formatShortTime(item.arrivalIso),
      departureIso: item.departureIso,
      arrivalIso: item.arrivalIso,
      durationMinutes: item.durationMinutes,
      stops: item.stops,
      cabinClass: item.offerCabin,
      baggageIncluded: item.baggageIncluded,
      passengerCount: ctx.passengerCount,
      fareTotal: item.fareTotal,
      currency: item.currency,
      trueCost: item.costBreakdown.totalTrueCost,
      costBreakdown: item.costBreakdown,
      tag,
      aiRationale: fallbackRationale,
      fareRules: item.fareRules,
    };
  });
}

// ---------------------------------------------------------------------------
// Gemini AI Alert & Reasoning Generation (FR-4.2 + NFR-2.4 Timeout Safe)
// ---------------------------------------------------------------------------
interface GeminiRecoveryCopy {
  reasoningSummary: string;
  passengerAlert: string;
  optionReasons: Record<string, string>;
}

function buildFallbackRecoveryCopy(
  ctx: NormalizedDisruptionContext,
  options: RecoveryOption[]
): GeminiRecoveryCopy {
  const statusText =
    ctx.status === "CANCELLED"
      ? "has been cancelled"
      : ctx.status === "MISSED_CONNECTION"
        ? "has a missed connection"
        : `is delayed by ${ctx.delayMinutes} minutes`;

  const optionReasons: Record<string, string> = {};
  for (const opt of options) {
    optionReasons[opt.offerId] = opt.aiRationale;
  }

  const lines = options.map(
    (o) =>
      `${o.rank}. [${o.category}] ${o.airline} (${o.flightNumber}) — Departs ${o.departure}, ${o.stops === 0 ? "Direct" : `${o.stops} stop(s)`}, ${o.fareTotal} ${o.currency} (True-Cost score: $${o.trueCost})`
  );

  return {
    reasoningSummary: `Selected top ${options.length} Duffel Sandbox alternatives for ${ctx.passengerCount} passenger(s) on ${ctx.originIata}➔${ctx.destinationIata} optimizing arrival speed, True-Cost impact, and cabin/routing convenience.`,
    passengerAlert: `Hi ${ctx.passengerName}, we detected that your flight ${ctx.flightNumber} (${ctx.originIata}➔${ctx.destinationIata}) ${statusText}. To protect your trip for ${ctx.passengerCount} traveler(s), we found ${options.length} ready-to-confirm replacement options:\n${lines.join("\n")}\nTap any option to confirm your instant 1-tap rebooking.`,
    optionReasons,
  };
}

async function generateGeminiRecoveryCopy(
  ctx: NormalizedDisruptionContext,
  options: RecoveryOption[],
  remainingBudgetMs: number,
  logs: string[],
  startMs: number
): Promise<{
  copy: GeminiRecoveryCopy;
  modelUsed: string | null;
}> {
  const fallback = buildFallbackRecoveryCopy(ctx, options);
  const apiKey = process.env.GEMINI_API_KEY?.trim();

  if (!apiKey || remainingBudgetMs < 1200 || options.length === 0) {
    logStep(
      logs,
      startMs,
      `ℹ️ Using deterministic passenger alert fallback (${!apiKey ? "missing GEMINI_API_KEY" : "tight SLA budget"}).`
    );
    return { copy: fallback, modelUsed: null };
  }

  const baseURL =
    process.env.GEMINI_BASE_URL?.trim() || GEMINI_OPENAI_BASE_URL;
  const timeoutMs = Math.min(
    GEMINI_CALL_TIMEOUT_MS,
    Math.max(1200, remainingBudgetMs - 400)
  );

  const client = new OpenAI({
    apiKey,
    baseURL,
    timeout: timeoutMs,
    maxRetries: 0,
  });

  const candidates = getGeminiModelCandidates();
  const compactOptions = options.map((o) => ({
    offerId: o.offerId,
    rank: o.rank,
    category: o.category,
    airline: o.airline,
    flightNumber: o.flightNumber,
    departure: o.departure,
    arrival: o.arrival,
    stops: o.stops,
    cabinClass: o.cabinClass,
    baggageIncluded: o.baggageIncluded,
    fareTotal: `${o.fareTotal} ${o.currency}`,
    trueCostScoreUsd: o.trueCost,
    fareDifference: o.costBreakdown.fareDifference,
    arrivalDelayHours: o.costBreakdown.arrivalDelayHours,
  }));

  const prompt = `You are Agent 3 (Proactive Disruption Recovery Concierge).
  Generate a concise reasoning summary and an empathetic, clear passenger notification for a disrupted itinerary.
  STRICT RULES:
  - Use ONLY the exact flight numbers, airlines, times, and prices provided below. Never invent numbers.
  - Emphasize that all ${ctx.passengerCount} passenger(s) are kept together on the same PNR.
  - Reply in ${ctx.language === "ar" ? "natural warm Arabic (with clear flight codes)" : "clear, empathetic English"}.
  - Return strictly valid JSON with keys: "reasoningSummary" (string, max 2 sentences), "passengerAlert" (string, concise WhatsApp/iOS alert), and "optionReasons" (object mapping each offerId to a 1-sentence reason).

  DISRUPTION EVENT:
  - Passenger: ${ctx.passengerName} (Group size: ${ctx.passengerCount})
  - Flight: ${ctx.flightNumber} (${ctx.originIata} -> ${ctx.destinationIata}, ${ctx.departureDate})
  - Status: ${ctx.status}${ctx.delayMinutes > 0 ? ` (${ctx.delayMinutes} mins)` : ""}
  - Cabin: ${ctx.cabinClass}

  PRE-SCORED TOP ${compactOptions.length} OPTIONS:
  ${JSON.stringify(compactOptions, null, 2)}`;

  for (const modelName of candidates) {
    const attemptStart = Date.now();
    try {
      const completion = await withTimeout(
        client.chat.completions.create({
          model: modelName,
          messages: [{ role: "user", content: prompt }],
          response_format: { type: "json_object" },
          temperature: 0.3,
        }),
        timeoutMs,
        `Gemini (${modelName})`
      );

      const content = completion.choices[0]?.message?.content ?? "";
      const parsed = extractJsonObject<Partial<GeminiRecoveryCopy>>(content);
      if (
        parsed &&
        typeof parsed.passengerAlert === "string" &&
        parsed.passengerAlert.trim().length > 0
      ) {
        logStep(
          logs,
          startMs,
          `🤖 Gemini (${modelName}) generated passenger alert & reasoning in ${Date.now() - attemptStart}ms.`
        );
        return {
          copy: {
            reasoningSummary:
              typeof parsed.reasoningSummary === "string" &&
                parsed.reasoningSummary.trim()
                ? parsed.reasoningSummary.trim()
                : fallback.reasoningSummary,
            passengerAlert: parsed.passengerAlert.trim(),
            optionReasons:
              parsed.optionReasons && typeof parsed.optionReasons === "object"
                ? parsed.optionReasons
                : fallback.optionReasons,
          },
          modelUsed: modelName,
        };
      }
    } catch (err) {
      logStep(
        logs,
        startMs,
        `⚠️ Gemini (${modelName}) unavailable (${err instanceof Error ? err.message : String(err)}); trying fallback.`
      );
      if (Date.now() - startMs > SLA_TARGET_MS - 1800) {
        break;
      }
    }
  }

  return { copy: fallback, modelUsed: null };
}

// ---------------------------------------------------------------------------
// Supabase Persistence (Strictly Isolated to Agent 3 Tables)
// ---------------------------------------------------------------------------
async function persistDisruptionEventToSupabase(
  record: StoredDisruptionRecord
): Promise<{ persisted: boolean; warning: string | null }> {
  try {
    const supabase = getSupabaseClient();
    const { context } = record;
    const row = {
      id: context.disruptionEventId,
      order_id: context.orderId,
      duffel_order_id: context.duffelOrderId,
      original_pnr: context.originalPnr,
      flight_number: context.flightNumber,
      origin_iata: context.originIata,
      destination_iata: context.destinationIata,
      departure_date: context.departureDate,
      status: context.status,
      delay_minutes: context.delayMinutes,
      severity:
        context.status === "CANCELLED" ||
          context.status === "MISSED_CONNECTION" ||
          context.delayMinutes >= MINOR_DELAY_THRESHOLD_MINS
          ? "major"
          : "minor",
      action_required: record.recoveryStatus !== "monitoring",
      recovery_status: record.recoveryStatus,
      passenger_count: context.passengerCount,
      passenger_name: context.passengerName,
      cabin_class: context.cabinClass,
      original_fare: context.originalFare,
      original_currency: context.originalCurrency,
      ranked_options: record.options,
      ai_alert_message: record.aiAlert,
      ai_reasoning_summary: record.aiReasoningSummary,
      ai_model_used: record.aiModelUsed,
      escalation_reason: record.escalationReason,
      latency_ms: record.latencyMs,
      logs: record.logs,
      created_at: record.createdAt,
      updated_at: new Date().toISOString(),
    };

    const { error } = await withTimeout(
      Promise.resolve(
        supabase
          .from("disruption_events")
          .upsert(row, { onConflict: "id" })
      ),
      2000,
      "Supabase disruption_events upsert"
    );

    if (error) {
      return {
        persisted: false,
        warning: `Supabase disruption_events write skipped: ${error.message}. Run supabase/agent3_disruption_migration.sql in Supabase SQL Editor.`,
      };
    }

    return { persisted: true, warning: null };
  } catch (err) {
    return {
      persisted: false,
      warning: `Supabase unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function fetchDisruptionEventById(
  disruptionEventId: string
): Promise<StoredDisruptionRecord | null> {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await withTimeout(
      Promise.resolve(
        supabase
          .from("disruption_events")
          .select("*")
          .eq("id", disruptionEventId)
          .maybeSingle()
      ),
      2000,
      "Supabase disruption_events lookup"
    );

    if (!error && data) {
      return {
        context: {
          disruptionEventId: data.id,
          orderId: data.order_id,
          duffelOrderId: data.duffel_order_id,
          originalPnr: data.original_pnr,
          flightNumber: data.flight_number,
          originIata: data.origin_iata,
          destinationIata: data.destination_iata,
          departureDate: data.departure_date,
          scheduledArrivalTime: null,
          status: data.status,
          delayMinutes: data.delay_minutes,
          passengerName: data.passenger_name ?? "Passenger",
          phoneNumber: null,
          passengerCount: data.passenger_count ?? 1,
          cabinClass: normalizeCabinClass(data.cabin_class),
          originalFare: Number(data.original_fare ?? 0),
          originalCurrency: data.original_currency ?? "USD",
          originalStops: 0,
          originalAirlineIata:
            String(data.flight_number || "")
              .replace(/\s+/g, "")
              .slice(0, 2)
              .toUpperCase() || "EK",
          language: "en",
          simulateZeroAlternatives: false,
          savedProfile: null,
        },
        options: Array.isArray(data.ranked_options) ? data.ranked_options : [],
        recoveryStatus: data.recovery_status,
        aiAlert: data.ai_alert_message,
        aiReasoningSummary: data.ai_reasoning_summary,
        aiModelUsed: data.ai_model_used,
        escalationReason: data.escalation_reason,
        logs: Array.isArray(data.logs) ? data.logs : [],
        latencyMs: data.latency_ms ?? 0,
        createdAt: data.created_at,
      };
    }
  } catch {
    // Fall back to memory store
  }

  return memoryDisruptionStore.get(disruptionEventId) ?? null;
}

async function persistRebookingAuditToSupabase(params: {
  rebookingId: string;
  disruptionEventId: string;
  selectedOfferId: string;
  replacementOfferId: string | null;
  duffelOrderId: string | null;
  newPnr: string | null;
  airlineName: string | null;
  flightNumber: string | null;
  originIata: string;
  destinationIata: string;
  passengerCount: number;
  passengers: unknown[];
  totalPaid: number | null;
  currency: string | null;
  trueCost: number | null;
  categoryLabel: string | null;
  status: "confirmed" | "expired_refreshed" | "expired_failed" | "failed";
  errorMessage: string | null;
  latencyMs: number;
}): Promise<{ persisted: boolean; warning: string | null }> {
  try {
    const supabase = getSupabaseClient();
    const { error } = await withTimeout(
      Promise.resolve(
        supabase.from("disruption_rebookings").insert({
          id: params.rebookingId,
          disruption_event_id: params.disruptionEventId,
          selected_offer_id: params.selectedOfferId,
          replacement_offer_id: params.replacementOfferId,
          duffel_order_id: params.duffelOrderId,
          new_pnr: params.newPnr,
          airline_name: params.airlineName,
          flight_number: params.flightNumber,
          origin_iata: params.originIata,
          destination_iata: params.destinationIata,
          passenger_count: params.passengerCount,
          passengers: params.passengers,
          total_paid: params.totalPaid,
          currency: params.currency,
          true_cost: params.trueCost,
          category_label: params.categoryLabel,
          status: params.status,
          error_message: params.errorMessage,
          latency_ms: params.latencyMs,
        })
      ),
      2000,
      "Supabase disruption_rebookings insert"
    );

    if (error) {
      return {
        persisted: false,
        warning: `Supabase disruption_rebookings write skipped: ${error.message}`,
      };
    }

    if (
      params.status === "confirmed" ||
      params.status === "expired_refreshed"
    ) {
      await Promise.resolve(
        supabase
          .from("disruption_events")
          .update({
            recovery_status: "rebooked",
            updated_at: new Date().toISOString(),
          })
          .eq("id", params.disruptionEventId)
      );
    }

    return { persisted: true, warning: null };
  } catch (err) {
    return {
      persisted: false,
      warning: `Supabase unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Core Agent 3 Disruption Pipeline (FR-4.1, FR-4.2, FR-4.4, NFR-2.4)
// ---------------------------------------------------------------------------
export async function runDisruptionAgent(
  rawInput: TriggerDisruptionInput
): Promise<DisruptionPipelineResult> {
  const startMs = Date.now();
  const logs: string[] = [];

  const ctx = await resolveDisruptionContext(rawInput, logs, startMs);

  logStep(
    logs,
    startMs,
    `🚨 Webhook Received: Flight ${ctx.flightNumber} (${ctx.originIata} ➔ ${ctx.destinationIata}, ${ctx.departureDate}) | Status=${ctx.status}${ctx.delayMinutes > 0 ? ` (${ctx.delayMinutes}m)` : ""} | Pax=${ctx.passengerCount}.`
  );

  // FR-4.1: Threshold check (< 120m delay = silent monitoring only)
  const isMajorDisruption =
    ctx.status === "CANCELLED" ||
    ctx.status === "MISSED_CONNECTION" ||
    ctx.delayMinutes >= MINOR_DELAY_THRESHOLD_MINS;

  if (!isMajorDisruption) {
    logStep(
      logs,
      startMs,
      `ℹ️ Minor delay (${ctx.delayMinutes}m < ${MINOR_DELAY_THRESHOLD_MINS}m threshold). Silent monitoring mode: NO Duffel search and NO passenger alert triggered.`
    );

    const latencyMs = Date.now() - startMs;
    const record: StoredDisruptionRecord = {
      context: ctx,
      options: [],
      recoveryStatus: "monitoring",
      aiAlert: null,
      aiReasoningSummary: null,
      aiModelUsed: null,
      escalationReason: null,
      logs,
      latencyMs,
      createdAt: new Date().toISOString(),
    };
    memoryDisruptionStore.set(ctx.disruptionEventId, record);

    const dbResult = await persistDisruptionEventToSupabase(record);
    if (dbResult.persisted) {
      logStep(
        logs,
        startMs,
        `🗄️ Logged silent monitoring event (${ctx.disruptionEventId}) to Supabase.`
      );
    } else if (dbResult.warning) {
      logStep(logs, startMs, `⚠️ ${dbResult.warning}`);
    }

    const finalLatency = Date.now() - startMs;
    return {
      disruptionEventId: ctx.disruptionEventId,
      actionRequired: false,
      severity: "minor",
      recoveryStatus: "monitoring",
      context: {
        flightNumber: ctx.flightNumber,
        originIata: ctx.originIata,
        destinationIata: ctx.destinationIata,
        departureDate: ctx.departureDate,
        status: ctx.status,
        delayMinutes: ctx.delayMinutes,
        passengerName: ctx.passengerName,
        passengerCount: ctx.passengerCount,
        cabinClass: ctx.cabinClass,
        originalFare: ctx.originalFare,
        originalCurrency: ctx.originalCurrency,
      },
      options: [],
      aiAlert: null,
      aiReasoningSummary: null,
      aiModelUsed: null,
      escalationGuidance: null,
      supabasePersisted: dbResult.persisted,
      supabaseWarning: dbResult.warning,
      latencyMs: finalLatency,
      slaPassed: finalLatency < SLA_TARGET_MS,
      logs,
    };
  }

  // Major disruption -> Trigger automated recovery pipeline
  logStep(
    logs,
    startMs,
    `⚡ Major disruption confirmed! Launching Duffel Sandbox search for ${ctx.passengerCount} passenger(s) (${ctx.originIata} ➔ ${ctx.destinationIata})...`
  );

  let rawOffers: RankableOffer[] = [];
  let duffelError: string | null = null;
  let searchedDate = ctx.departureDate;

  if (ctx.simulateZeroAlternatives) {
    logStep(
      logs,
      startMs,
      `🧪 Zero-alternatives test mode enabled; skipping replacement flight results.`
    );
  } else {
    try {
      const search1 = await searchDuffelReplacementOffers(
        ctx.originIata,
        ctx.destinationIata,
        searchedDate,
        ctx.passengerCount,
        ctx.cabinClass
      );
      rawOffers = search1.offers;
      logStep(
        logs,
        startMs,
        `🔍 Duffel Sandbox (${search1.offerRequestId}): Received ${rawOffers.length} offers for ${searchedDate}.`
      );

      // FR-4.4: Check within 24h (+1 day) if initial date returned 0 offers and budget remains
      if (rawOffers.length === 0 && Date.now() - startMs < 4500) {
        const nextDay = addDaysIsoDate(searchedDate, 1);
        logStep(
          logs,
          startMs,
          `🔄 0 offers on ${searchedDate}; checking next day within 24h window (${nextDay})...`
        );
        const search2 = await searchDuffelReplacementOffers(
          ctx.originIata,
          ctx.destinationIata,
          nextDay,
          ctx.passengerCount,
          ctx.cabinClass
        );
        rawOffers = search2.offers;
        searchedDate = nextDay;
        logStep(
          logs,
          startMs,
          `🔍 Duffel 24h fallback (${search2.offerRequestId}): Received ${rawOffers.length} offers for ${nextDay}.`
        );
      }
    } catch (err) {
      duffelError = formatDuffelError(err);
      logStep(logs, startMs, `⚠️ Duffel API error/timeout: ${duffelError}`);
    }
  }

  const top3Options = scoreAndSelectTop3Offers(rawOffers, ctx);

  // FR-4.4: Zero alternatives or Duffel API timeout/failure -> Escalation & Refund/Voucher guidance
  if (top3Options.length === 0) {
    const escalationReason = duffelError
      ? `Duffel recovery search failed or timed out: ${duffelError}`
      : `No valid replacement flights available within 24 hours for ${ctx.originIata} ➔ ${ctx.destinationIata} (${ctx.passengerCount} pax).`;

    const recommendedAction =
      ctx.status === "CANCELLED"
        ? "Eligible for full airline involuntary refund or travel voucher under passenger protection rules. Human concierge escalation flagged."
        : "No same-day/24h rebooking inventory found. Flagged for priority human concierge desk & airline re-protection voucher.";

    const escalationAlert = `Hi ${ctx.passengerName}, your flight ${ctx.flightNumber} (${ctx.originIata}➔${ctx.destinationIata}) encountered a major disruption and no automated Duffel rebooking inventory is currently available within 24 hours for ${ctx.passengerCount} traveler(s). Our human concierge team has been alerted to process an involuntary refund, travel voucher, or interline re-protection for you immediately.`;

    logStep(logs, startMs, `🛟 ${escalationReason} Flagged for human escalation.`);

    const latencyMs = Date.now() - startMs;
    const record: StoredDisruptionRecord = {
      context: { ...ctx, departureDate: searchedDate },
      options: [],
      recoveryStatus: "escalation_required",
      aiAlert: escalationAlert,
      aiReasoningSummary: recommendedAction,
      aiModelUsed: null,
      escalationReason,
      logs,
      latencyMs,
      createdAt: new Date().toISOString(),
    };
    memoryDisruptionStore.set(ctx.disruptionEventId, record);
    const dbResult = await persistDisruptionEventToSupabase(record);
    if (dbResult.persisted) {
      logStep(logs, startMs, `🗄️ Escalation event logged to Supabase.`);
    } else if (dbResult.warning) {
      logStep(logs, startMs, `⚠️ ${dbResult.warning}`);
    }

    const finalLatency = Date.now() - startMs;
    return {
      disruptionEventId: ctx.disruptionEventId,
      actionRequired: true,
      severity: "major",
      recoveryStatus: "escalation_required",
      context: {
        flightNumber: ctx.flightNumber,
        originIata: ctx.originIata,
        destinationIata: ctx.destinationIata,
        departureDate: searchedDate,
        status: ctx.status,
        delayMinutes: ctx.delayMinutes,
        passengerName: ctx.passengerName,
        passengerCount: ctx.passengerCount,
        cabinClass: ctx.cabinClass,
        originalFare: ctx.originalFare,
        originalCurrency: ctx.originalCurrency,
      },
      options: [],
      aiAlert: escalationAlert,
      aiReasoningSummary: recommendedAction,
      aiModelUsed: null,
      escalationGuidance: {
        reason: escalationReason,
        recommendedAction,
        humanHandoffRequired: true,
      },
      supabasePersisted: dbResult.persisted,
      supabaseWarning: dbResult.warning,
      latencyMs: finalLatency,
      slaPassed: finalLatency < SLA_TARGET_MS,
      logs,
    };
  }

  logStep(
    logs,
    startMs,
    `🧮 True-Cost engine scored ${rawOffers.length} offers and selected Top ${top3Options.length}: ${top3Options.map((o) => `${o.category}=${o.flightNumber}($${o.trueCost})`).join(", ")}.`
  );

  // FR-4.2: Gemini AI reasoning + empathetic passenger alert within remaining SLA budget
  const remainingBudgetMs = SLA_TARGET_MS - (Date.now() - startMs);
  const { copy, modelUsed } = await generateGeminiRecoveryCopy(
    { ...ctx, departureDate: searchedDate },
    top3Options,
    remainingBudgetMs,
    logs,
    startMs
  );

  for (const opt of top3Options) {
    if (copy.optionReasons[opt.offerId]) {
      opt.aiRationale = copy.optionReasons[opt.offerId];
    }
  }

  const preDbLatency = Date.now() - startMs;
  const record: StoredDisruptionRecord = {
    context: { ...ctx, departureDate: searchedDate },
    options: top3Options,
    recoveryStatus: "options_presented",
    aiAlert: copy.passengerAlert,
    aiReasoningSummary: copy.reasoningSummary,
    aiModelUsed: modelUsed,
    escalationReason: null,
    logs,
    latencyMs: preDbLatency,
    createdAt: new Date().toISOString(),
  };
  memoryDisruptionStore.set(ctx.disruptionEventId, record);

  const dbResult = await persistDisruptionEventToSupabase(record);
  if (dbResult.persisted) {
    logStep(
      logs,
      startMs,
      `🗄️ Logged disruption event & Top-${top3Options.length} options to Supabase (${ctx.disruptionEventId}).`
    );
  } else if (dbResult.warning) {
    logStep(logs, startMs, `⚠️ ${dbResult.warning}`);
  }

  const finalLatency = Date.now() - startMs;
  logStep(
    logs,
    startMs,
    `✅ Recovery pipeline ready in ${finalLatency}ms (${finalLatency < SLA_TARGET_MS ? "SLA <10s PASSED" : "SLA >10s EXCEEDED"}).`
  );

  return {
    disruptionEventId: ctx.disruptionEventId,
    actionRequired: true,
    severity: "major",
    recoveryStatus: "options_presented",
    context: {
      flightNumber: ctx.flightNumber,
      originIata: ctx.originIata,
      destinationIata: ctx.destinationIata,
      departureDate: searchedDate,
      status: ctx.status,
      delayMinutes: ctx.delayMinutes,
      passengerName: ctx.passengerName,
      passengerCount: ctx.passengerCount,
      cabinClass: ctx.cabinClass,
      originalFare: ctx.originalFare,
      originalCurrency: ctx.originalCurrency,
    },
    options: top3Options,
    aiAlert: copy.passengerAlert,
    aiReasoningSummary: copy.reasoningSummary,
    aiModelUsed: modelUsed,
    escalationGuidance: null,
    supabasePersisted: dbResult.persisted,
    supabaseWarning: dbResult.warning,
    latencyMs: finalLatency,
    slaPassed: finalLatency < SLA_TARGET_MS,
    logs,
  };
}

// ---------------------------------------------------------------------------
// 1-Tap Rebooking Confirmation & Group Integrity (FR-4.3 & FR-4.4)
// ---------------------------------------------------------------------------
type DuffelCreateOrderPassengers = Parameters<
  ReturnType<typeof getDuffelClient>["orders"]["create"]
>[0]["passengers"];

async function buildDuffelPassengersForOffer(
  offer: RankableOffer,
  ctx: NormalizedDisruptionContext,
  overridePassengers?: ConfirmRebookingInput["passengers"]
): Promise<DuffelCreateOrderPassengers> {
  let profile: SavedProfile | null = ctx.savedProfile;

  // Attempt read-only lookup of Ahmed/Sara seeded profile if none attached
  if (!profile) {
    try {
      const candidatePhone =
        ctx.passengerName.toLowerCase().includes("sara")
          ? "whatsapp:+971509876543"
          : "whatsapp:+971501234567";
      profile = await withTimeout(
        getSavedProfileByPhone(candidatePhone),
        1200,
        "Profile lookup for booking"
      );
    } catch {
      profile = null;
    }
  }

  const nameParts = ctx.passengerName.trim().split(/\s+/);
  const defaultGiven = profile?.givenName || nameParts[0] || "Ahmed";
  const defaultFamily =
    profile?.familyName ||
    (nameParts.length > 1 ? nameParts.slice(1).join(" ") : "Al Mansoori");
  const defaultTitle = profile?.title || "mr";
  const defaultGender = profile?.gender || inferGenderFromTitle(defaultTitle);
  const defaultDob = profile?.dateOfBirth || "1995-04-12";
  const defaultEmail = profile?.email || "traveler.sandbox@example.com";
  const defaultPhone = "+971501234567";
  const requiresDocs = offer.passenger_identity_documents_required;

  return offer.passengers.map((offerPax, idx) => {
    const companionNames = ["Sara", "Omar", "Layla", "Kareem", "Nour", "Youssef", "Mona", "Tarek"];
    const custom = overridePassengers?.[idx];
    const isPrimary = idx === 0;
    const title = custom?.title ?? (isPrimary ? defaultTitle : "mr");
    const gender = custom?.gender ?? (isPrimary ? defaultGender : "m");
    const rawGiven =
      custom?.givenName?.trim() ||
      (isPrimary ? defaultGiven : companionNames[(idx - 1) % companionNames.length]);
    const givenName = rawGiven.replace(/[^a-zA-Z\s'-]/g, "").trim() || "Ahmed";
    const familyName =
      (custom?.familyName?.trim() || defaultFamily).replace(/[^a-zA-Z\s'-]/g, "").trim() || "Mansour";
    const bornOn = custom?.dateOfBirth || (isPrimary ? defaultDob : "1996-06-15");
    const email = custom?.email?.trim() || defaultEmail;
    const rawPhone = custom?.phoneNumber?.trim() || defaultPhone;
    const phoneNumber = rawPhone.replace(/^whatsapp:/i, "");

    const basePassenger: DuffelCreateOrderPassengers[number] = {
      id: offerPax.id,
      title,
      gender,
      given_name: givenName,
      family_name: familyName,
      born_on: bornOn,
      email,
      phone_number: phoneNumber.startsWith("+") ? phoneNumber : `+${phoneNumber}`,
    };

    if (requiresDocs) {
      basePassenger.identity_documents = [
        {
          type: "passport",
          unique_identifier:
            custom?.passportNumber ||
            profile?.passportNumber ||
            `A1234567${idx}`,
          issuing_country_code:
            custom?.nationality || profile?.nationality || "AE",
          expires_on:
            custom?.passportExpiry || profile?.passportExpiry || "2030-08-20",
        },
      ];
    }

    return basePassenger;
  });
}

export async function confirmDisruptionRebooking(
  input: ConfirmRebookingInput
): Promise<ConfirmRebookingResult> {
  const startMs = Date.now();
  const logs: string[] = [];
  const rebookingId = `rebk_${crypto.randomUUID().slice(0, 12)}`;

  const eventRecord = await fetchDisruptionEventById(input.disruptionEventId);
  if (!eventRecord) {
    return {
      success: false,
      code: "DISRUPTION_NOT_FOUND",
      rebookingId,
      disruptionEventId: input.disruptionEventId,
      duffelOrderId: null,
      newPnr: null,
      airline: null,
      flightNumber: null,
      originIata: null,
      destinationIata: null,
      departureIso: null,
      arrivalIso: null,
      passengerCount: 1,
      totalPaid: null,
      currency: null,
      expiredRefreshed: false,
      originalOfferId: input.offerId,
      executedOfferId: null,
      message: `Disruption event '${input.disruptionEventId}' was not found.`,
      supabasePersisted: false,
      supabaseWarning: null,
      latencyMs: Date.now() - startMs,
      logs: [`[0ms] ❌ Disruption event ${input.disruptionEventId} not found.`],
    };
  }

  const ctx = eventRecord.context;
  const selectedOpt = eventRecord.options.find(
    (o) => o.offerId === input.offerId || o.id === input.offerId
  );

  logStep(
    logs,
    startMs,
    `🎟️ 1-Tap Rebooking requested for ${ctx.disruptionEventId} | Offer=${input.offerId} | Group Size=${ctx.passengerCount}.`
  );

  const duffel = getDuffelClient();
  let activeOffer: RankableOffer | null = null;
  let expiredRefreshed = false;

  // Step 1: Validate offer or detect expiration
  try {
    if (input.simulateExpiredOffer) {
      throw new Error("Simulated Duffel offer expired (410 Gone)");
    }

    const offerRes = await withTimeout(
      duffel.offers.get(input.offerId),
      DUFFEL_OFFER_GET_TIMEOUT_MS,
      "Duffel offers.get"
    );
    const fetchedOffer = offerRes.data;
    const expiresMs = Date.parse(fetchedOffer.expires_at);
    const createdMs = Date.parse(fetchedOffer.created_at);
    if (
      Number.isFinite(expiresMs) &&
      Number.isFinite(createdMs) &&
      expiresMs <= createdMs
    ) {
      throw new Error(`Offer ${input.offerId} expired at ${fetchedOffer.expires_at}`);
    }
    if (fetchedOffer.passengers.length !== ctx.passengerCount) {
      return {
        success: false,
        code: "PASSENGER_COUNT_MISMATCH",
        rebookingId,
        disruptionEventId: ctx.disruptionEventId,
        duffelOrderId: null,
        newPnr: null,
        airline: null,
        flightNumber: null,
        originIata: ctx.originIata,
        destinationIata: ctx.destinationIata,
        departureIso: null,
        arrivalIso: null,
        passengerCount: ctx.passengerCount,
        totalPaid: null,
        currency: null,
        expiredRefreshed: false,
        originalOfferId: input.offerId,
        executedOfferId: null,
        message: `Group integrity check failed: offer has ${fetchedOffer.passengers.length} passenger(s), expected ${ctx.passengerCount}.`,
        supabasePersisted: false,
        supabaseWarning: null,
        latencyMs: Date.now() - startMs,
        logs,
      };
    }

    activeOffer = fetchedOffer;
    logStep(
      logs,
      startMs,
      `✅ Verified live Duffel offer ${activeOffer.id} (${activeOffer.total_amount} ${activeOffer.total_currency}, ${activeOffer.passengers.length} pax).`
    );
  } catch (err) {
    if (!isOfferExpiredError(err) && !input.simulateExpiredOffer) {
      const errMsg = formatDuffelError(err);
      logStep(logs, startMs, `❌ Duffel offer verification failed: ${errMsg}`);
      const audit = await persistRebookingAuditToSupabase({
        rebookingId,
        disruptionEventId: ctx.disruptionEventId,
        selectedOfferId: input.offerId,
        replacementOfferId: null,
        duffelOrderId: null,
        newPnr: null,
        airlineName: selectedOpt?.airline ?? null,
        flightNumber: selectedOpt?.flightNumber ?? null,
        originIata: ctx.originIata,
        destinationIata: ctx.destinationIata,
        passengerCount: ctx.passengerCount,
        passengers: [],
        totalPaid: null,
        currency: null,
        trueCost: selectedOpt?.trueCost ?? null,
        categoryLabel: selectedOpt?.category ?? null,
        status: "failed",
        errorMessage: errMsg,
        latencyMs: Date.now() - startMs,
      });
      return {
        success: false,
        code: "DUFFEL_ORDER_FAILED",
        rebookingId,
        disruptionEventId: ctx.disruptionEventId,
        duffelOrderId: null,
        newPnr: null,
        airline: selectedOpt?.airline ?? null,
        flightNumber: selectedOpt?.flightNumber ?? null,
        originIata: ctx.originIata,
        destinationIata: ctx.destinationIata,
        departureIso: null,
        arrivalIso: null,
        passengerCount: ctx.passengerCount,
        totalPaid: null,
        currency: null,
        expiredRefreshed: false,
        originalOfferId: input.offerId,
        executedOfferId: null,
        message: `Could not verify offer: ${errMsg}`,
        supabasePersisted: audit.persisted,
        supabaseWarning: audit.warning,
        latencyMs: Date.now() - startMs,
        logs,
      };
    }

    // FR-4.4: Offer expired -> Auto re-query closest live match with exact passengerCount
    logStep(
      logs,
      startMs,
      `⏳ Offer ${input.offerId} expired! Auto-refreshing live Duffel inventory for ${ctx.originIata} ➔ ${ctx.destinationIata} (${ctx.passengerCount} pax)...`
    );

    try {
      const refreshedSearch = await searchDuffelReplacementOffers(
        ctx.originIata,
        ctx.destinationIata,
        ctx.departureDate,
        ctx.passengerCount,
        ctx.cabinClass
      );
      const freshRefreshed = refreshedSearch.offers.filter((o) =>
        isFreshDuffelOffer(o, ctx.passengerCount)
      );
      const windowRefreshed = freshRefreshed.filter((o) =>
        isOfferWithinRecoveryWindow(o, ctx.departureDate)
      );
      const validRefreshed =
        windowRefreshed.length > 0 ? windowRefreshed : freshRefreshed;

      // Prefer same airline/flight number, else lowest total_amount
      const preferredMatch = selectedOpt
        ? validRefreshed.find((o) => {
          const seg = o.slices[0].segments[0];
          const fNum = `${seg.marketing_carrier.iata_code ?? o.owner.iata_code} ${seg.marketing_carrier_flight_number}`;
          return (
            fNum === selectedOpt.flightNumber ||
            o.owner.iata_code === selectedOpt.airlineIata
          );
        })
        : undefined;

      const sortedByPrice = [...validRefreshed].sort(
        (a, b) => Number(a.total_amount) - Number(b.total_amount)
      );
      activeOffer = preferredMatch ?? sortedByPrice[0] ?? null;

      if (!activeOffer) {
        const msg =
          "The selected Duffel offer expired and no live replacement flight was found.";
        logStep(logs, startMs, `❌ ${msg}`);
        const audit = await persistRebookingAuditToSupabase({
          rebookingId,
          disruptionEventId: ctx.disruptionEventId,
          selectedOfferId: input.offerId,
          replacementOfferId: null,
          duffelOrderId: null,
          newPnr: null,
          airlineName: selectedOpt?.airline ?? null,
          flightNumber: selectedOpt?.flightNumber ?? null,
          originIata: ctx.originIata,
          destinationIata: ctx.destinationIata,
          passengerCount: ctx.passengerCount,
          passengers: [],
          totalPaid: null,
          currency: null,
          trueCost: selectedOpt?.trueCost ?? null,
          categoryLabel: selectedOpt?.category ?? null,
          status: "expired_failed",
          errorMessage: msg,
          latencyMs: Date.now() - startMs,
        });
        return {
          success: false,
          code: "OFFER_EXPIRED_NO_REPLACEMENT",
          rebookingId,
          disruptionEventId: ctx.disruptionEventId,
          duffelOrderId: null,
          newPnr: null,
          airline: selectedOpt?.airline ?? null,
          flightNumber: selectedOpt?.flightNumber ?? null,
          originIata: ctx.originIata,
          destinationIata: ctx.destinationIata,
          departureIso: null,
          arrivalIso: null,
          passengerCount: ctx.passengerCount,
          totalPaid: null,
          currency: null,
          expiredRefreshed: false,
          originalOfferId: input.offerId,
          executedOfferId: null,
          message: msg,
          supabasePersisted: audit.persisted,
          supabaseWarning: audit.warning,
          latencyMs: Date.now() - startMs,
          logs,
        };
      }

      expiredRefreshed = true;
      logStep(
        logs,
        startMs,
        `🔄 Auto-refreshed with live offer ${activeOffer.id} (${activeOffer.owner.name}, ${activeOffer.total_amount} ${activeOffer.total_currency}).`
      );
    } catch (refreshErr) {
      const msg = formatDuffelError(refreshErr);
      logStep(logs, startMs, `❌ Auto-refresh search failed: ${msg}`);
      return {
        success: false,
        code: "OFFER_EXPIRED_NO_REPLACEMENT",
        rebookingId,
        disruptionEventId: ctx.disruptionEventId,
        duffelOrderId: null,
        newPnr: null,
        airline: selectedOpt?.airline ?? null,
        flightNumber: selectedOpt?.flightNumber ?? null,
        originIata: ctx.originIata,
        destinationIata: ctx.destinationIata,
        departureIso: null,
        arrivalIso: null,
        passengerCount: ctx.passengerCount,
        totalPaid: null,
        currency: null,
        expiredRefreshed: false,
        originalOfferId: input.offerId,
        executedOfferId: null,
        message: `Offer expired and refresh failed: ${msg}`,
        supabasePersisted: false,
        supabaseWarning: null,
        latencyMs: Date.now() - startMs,
        logs,
      };
    }
  }

  // Step 2: Create live Duffel Sandbox Order with exact passenger count
  const duffelPassengers = await buildDuffelPassengersForOffer(
    activeOffer,
    ctx,
    input.passengers
  );

  try {
    const orderResponse = await withTimeout(
      duffel.orders.create({
        type: "instant",
        selected_offers: [activeOffer.id],
        passengers: duffelPassengers,
        payments: [
          {
            type: "balance",
            amount: activeOffer.total_amount,
            currency: activeOffer.total_currency,
          },
        ],
        metadata: {
          agent: "agent3_disruption_recovery",
          disruption_event_id: ctx.disruptionEventId,
          passenger_count: String(ctx.passengerCount),
        },
      }),
      DUFFEL_ORDER_CREATE_TIMEOUT_MS,
      "Duffel orders.create"
    );

    const order = orderResponse.data;
    const firstSlice = order.slices[0];
    const firstSeg = firstSlice?.segments[0];
    const lastSeg = firstSlice?.segments[firstSlice.segments.length - 1];
    const flightNumber = firstSeg
      ? `${firstSeg.marketing_carrier.iata_code ?? order.owner.iata_code} ${firstSeg.marketing_carrier_flight_number}`.trim()
      : selectedOpt?.flightNumber ?? "N/A";
    const totalPaid = round2(Number(order.total_amount));

    logStep(
      logs,
      startMs,
      `🎫 Issued Duffel Sandbox Order ${order.id} | PNR=${order.booking_reference} | ${order.passengers.length} pax | ${totalPaid} ${order.total_currency}.`
    );

    const audit = await persistRebookingAuditToSupabase({
      rebookingId,
      disruptionEventId: ctx.disruptionEventId,
      selectedOfferId: input.offerId,
      replacementOfferId: expiredRefreshed ? activeOffer.id : null,
      duffelOrderId: order.id,
      newPnr: order.booking_reference,
      airlineName: order.owner.name,
      flightNumber,
      originIata: firstSeg?.origin.iata_code ?? ctx.originIata,
      destinationIata: lastSeg?.destination.iata_code ?? ctx.destinationIata,
      passengerCount: order.passengers.length,
      passengers: duffelPassengers,
      totalPaid,
      currency: order.total_currency,
      trueCost: selectedOpt?.trueCost ?? null,
      categoryLabel: selectedOpt?.category ?? null,
      status: expiredRefreshed ? "expired_refreshed" : "confirmed",
      errorMessage: null,
      latencyMs: Date.now() - startMs,
    });

    if (audit.persisted) {
      logStep(
        logs,
        startMs,
        `🗄️ Audit trail persisted to Supabase disruption_rebookings (${rebookingId}).`
      );
    } else if (audit.warning) {
      logStep(logs, startMs, `⚠️ ${audit.warning}`);
    }

    return {
      success: true,
      code: expiredRefreshed ? "REBOOKED_AFTER_REFRESH" : "REBOOKED",
      rebookingId,
      disruptionEventId: ctx.disruptionEventId,
      duffelOrderId: order.id,
      newPnr: order.booking_reference,
      airline: order.owner.name,
      flightNumber,
      originIata: firstSeg?.origin.iata_code ?? ctx.originIata,
      destinationIata: lastSeg?.destination.iata_code ?? ctx.destinationIata,
      departureIso: firstSeg?.departing_at ?? null,
      arrivalIso: lastSeg?.arriving_at ?? null,
      passengerCount: order.passengers.length,
      totalPaid,
      currency: order.total_currency,
      expiredRefreshed,
      originalOfferId: input.offerId,
      executedOfferId: activeOffer.id,
      message: expiredRefreshed
        ? `Original offer expired — automatically refreshed and confirmed PNR ${order.booking_reference} on ${order.owner.name} (${flightNumber}) for ${order.passengers.length} passenger(s).`
        : `Confirmed PNR ${order.booking_reference} on ${order.owner.name} (${flightNumber}) for ${order.passengers.length} passenger(s).`,
      supabasePersisted: audit.persisted,
      supabaseWarning: audit.warning,
      latencyMs: Date.now() - startMs,
      logs,
    };
  } catch (err) {
    const errMsg = formatDuffelError(err);
    logStep(logs, startMs, `❌ Duffel order creation failed: ${errMsg}`);

    const audit = await persistRebookingAuditToSupabase({
      rebookingId,
      disruptionEventId: ctx.disruptionEventId,
      selectedOfferId: input.offerId,
      replacementOfferId: expiredRefreshed ? activeOffer.id : null,
      duffelOrderId: null,
      newPnr: null,
      airlineName: activeOffer.owner.name,
      flightNumber: selectedOpt?.flightNumber ?? null,
      originIata: ctx.originIata,
      destinationIata: ctx.destinationIata,
      passengerCount: ctx.passengerCount,
      passengers: duffelPassengers,
      totalPaid: null,
      currency: activeOffer.total_currency,
      trueCost: selectedOpt?.trueCost ?? null,
      categoryLabel: selectedOpt?.category ?? null,
      status: "failed",
      errorMessage: errMsg,
      latencyMs: Date.now() - startMs,
    });

    return {
      success: false,
      code: "DUFFEL_ORDER_FAILED",
      rebookingId,
      disruptionEventId: ctx.disruptionEventId,
      duffelOrderId: null,
      newPnr: null,
      airline: activeOffer.owner.name,
      flightNumber: selectedOpt?.flightNumber ?? null,
      originIata: ctx.originIata,
      destinationIata: ctx.destinationIata,
      departureIso: null,
      arrivalIso: null,
      passengerCount: ctx.passengerCount,
      totalPaid: null,
      currency: activeOffer.total_currency,
      expiredRefreshed,
      originalOfferId: input.offerId,
      executedOfferId: activeOffer.id,
      message: `Duffel order creation failed gracefully: ${errMsg}`,
      supabasePersisted: audit.persisted,
      supabaseWarning: audit.warning,
      latencyMs: Date.now() - startMs,
      logs,
    };
  }
}

// ---------------------------------------------------------------------------
// Express App & Endpoints
// ---------------------------------------------------------------------------
export const app = express();
app.use(express.json({ limit: "1mb" }));

// CORS middleware so http://127.0.0.1:3000, http://localhost:3000, and local file:// test pages work cleanly
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

const SIMULATOR_HTML_PATH = path.resolve(process.cwd(), "simulator.html");

app.get("/", (_req: Request, res: Response) => {
  res.sendFile(SIMULATOR_HTML_PATH);
});

app.get("/api/health", async (_req: Request, res: Response) => {
  let supabaseOk = false;
  let agent3TablesReady = false;
  let supabaseError: string | null = null;

  try {
    const supabase = getSupabaseClient();
    const { error: baseErr } = await withTimeout(
      Promise.resolve(supabase.from("profiles").select("id").limit(1)),
      1500,
      "Supabase health"
    );
    supabaseOk = !baseErr;

    const { error: agent3Err } = await withTimeout(
      Promise.resolve(
        supabase.from("disruption_events").select("id").limit(1)
      ),
      1500,
      "Supabase Agent 3 health"
    );
    agent3TablesReady = !agent3Err;
    if (agent3Err) {
      supabaseError = agent3Err.message;
    }
  } catch (err) {
    supabaseError = err instanceof Error ? err.message : String(err);
  }

  res.json({
    ok: true,
    service: "agent3-disruption-recovery",
    duffelConfigured: Boolean(
      process.env.DUFFEL_ACCESS_TOKEN?.startsWith("duffel_test_")
    ),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    geminiModel: process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash",
    supabaseOk,
    agent3TablesReady,
    supabaseError,
    slaTargetMs: SLA_TARGET_MS,
  });
});

async function handleTriggerDisruption(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const body = (req.body ?? {}) as TriggerDisruptionInput;
    const result = await runDisruptionAgent(body);
    res.json(result);
  } catch (err) {
    next(err);
  }
}

app.post("/api/trigger-disruption", handleTriggerDisruption);
app.post("/webhook/disruption", handleTriggerDisruption);

app.post(
  "/api/confirm-rebooking",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = (req.body ?? {}) as Partial<ConfirmRebookingInput>;
      if (!body.disruptionEventId || !body.offerId) {
        res.status(400).json({
          success: false,
          code: "INVALID_REQUEST",
          message: "Both disruptionEventId and offerId are required.",
        });
        return;
      }

      const result = await confirmDisruptionRebooking({
        disruptionEventId: body.disruptionEventId,
        offerId: body.offerId,
        simulateExpiredOffer: Boolean(body.simulateExpiredOffer),
        passengers: body.passengers,
      });

      if (!result.success && result.code === "DISRUPTION_NOT_FOUND") {
        res.status(404).json(result);
        return;
      }
      if (!result.success && result.code === "OFFER_EXPIRED_NO_REPLACEMENT") {
        res.status(409).json(result);
        return;
      }

      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

app.get(
  "/api/disruptions",
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const supabase = getSupabaseClient();
      const [eventsRes, rebookingsRes] = await withTimeout(
        Promise.all([
          supabase
            .from("disruption_events")
            .select(
              "id, flight_number, origin_iata, destination_iata, departure_date, status, delay_minutes, severity, recovery_status, passenger_count, latency_ms, created_at"
            )
            .order("created_at", { ascending: false })
            .limit(10),
          supabase
            .from("disruption_rebookings")
            .select(
              "id, disruption_event_id, new_pnr, duffel_order_id, airline_name, flight_number, passenger_count, total_paid, currency, status, latency_ms, created_at"
            )
            .order("created_at", { ascending: false })
            .limit(10),
        ]),
        2000,
        "Supabase audit fetch"
      );

      if (eventsRes.error || rebookingsRes.error) {
        res.json({
          source: "memory",
          warning:
            eventsRes.error?.message ??
            rebookingsRes.error?.message ??
            "Agent 3 Supabase tables not initialized yet.",
          events: [...memoryDisruptionStore.values()]
            .slice(-10)
            .reverse()
            .map((r) => ({
              id: r.context.disruptionEventId,
              flight_number: r.context.flightNumber,
              origin_iata: r.context.originIata,
              destination_iata: r.context.destinationIata,
              departure_date: r.context.departureDate,
              status: r.context.status,
              delay_minutes: r.context.delayMinutes,
              severity: r.recoveryStatus === "monitoring" ? "minor" : "major",
              recovery_status: r.recoveryStatus,
              passenger_count: r.context.passengerCount,
              latency_ms: r.latencyMs,
              created_at: r.createdAt,
            })),
          rebookings: [],
        });
        return;
      }

      res.json({
        source: "supabase",
        warning: null,
        events: eventsRes.data ?? [],
        rebookings: rebookingsRes.data ?? [],
      });
    } catch (err) {
      next(err);
    }
  }
);

// Global error guard so Express never crashes on unexpected runtime errors (NFR-2.4)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error("[Agent 3 Server Error]", message);
  res.status(500).json({
    success: false,
    error: "AGENT3_INTERNAL_ERROR",
    message,
  });
});

const PORT = Number(process.env.PORT) || 3000;
const isDirectRun =
  typeof process !== "undefined" &&
  process.argv[1] &&
  path.basename(process.argv[1]).toLowerCase().includes("disruptionagent");

if (isDirectRun) {
  const HOST = "0.0.0.0";
  const server = app.listen(PORT, HOST, () => {
    console.log(
      `🚀 Agent 3 Disruption Recovery Server running at http://127.0.0.1:${PORT} (also http://localhost:${PORT})`
    );
  });

  // Keep the Windows Node.js event loop alive cleanly while Express listens
  const keepAliveTimer = setInterval(() => { }, 60_000);

  server.on("error", (err: NodeJS.ErrnoException) => {
    clearInterval(keepAliveTimer);
    if (err.code === "EADDRINUSE") {
      console.error(
        `❌ Port ${PORT} is already in use. Stop the existing process or set PORT in .env.`
      );
    } else {
      console.error("❌ Agent 3 HTTP server error:", err.message);
    }
    process.exit(1);
  });

  const shutdown = () => {
    clearInterval(keepAliveTimer);
    server.close(() => {
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
