import crypto from "node:crypto";
import OpenAI from "openai";
import { getDuffelClient, getDuffelErrorInfo } from "../config/duffel.js";
import {
  GEMINI_OPENAI_BASE_URL,
  getGeminiModelCandidates,
} from "../config/llm.js";
import {
  getBookedOrderById,
  getOrCreateSession,
  getSavedProfileByPhone,
  getSupabaseClient,
  saveBookedOrder,
  upsertSession,
} from "../config/supabase.js";
import {
  normalizeWhatsAppNumber,
  type SendWhatsAppResult,
} from "../config/twilio.js";
import { sendWhatsAppNotification } from "../config/whatsapp.js";
import {
  parseIsoDurationToMinutes,
  type RankableOffer,
} from "../services/trueCostRanker.js";
import type {
  AgentSessionState,
  BookedOrder,
  CabinClass,
  RankedFlight,
  SavedProfile,
  SupportedLanguage,
} from "../types.js";

// ---------------------------------------------------------------------------
// Constants & SLA Budgets (NFR-2.4: < 10s P95 End-to-End)
// ---------------------------------------------------------------------------
const MINOR_DELAY_THRESHOLD_MINS = 120;
const ARRIVAL_DELAY_HOURLY_USD = 50;
const EXTRA_STOP_PENALTY_USD = 75;
const CABIN_DOWNGRADE_PENALTY_PER_TIER_USD = 150;
const MISSING_BAG_COST_USD = 35; // Same estimate Agent 1 uses when Duffel has no bag price

const DUFFEL_SEARCH_TIMEOUT_MS = 5500;
const DUFFEL_OFFER_GET_TIMEOUT_MS = 3500;
const DUFFEL_ORDER_CREATE_TIMEOUT_MS = 20000;
const SUPABASE_WRITE_TIMEOUT_MS = 3000;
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
  checkedBags?: number; // Per traveler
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
  checkedBags: number;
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
  missingBags: number;
  missingBagCost: number;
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
  checkedBagsIncluded: number;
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
  whatsappDelivery?: SendWhatsAppResult | null;
  latencyMs: number;
  slaPassed: boolean;
  logs: string[];
}

export interface ConfirmRebookingInput {
  disruptionEventId: string;
  offerId: string;
  simulateExpiredOffer?: boolean;
  cancelOldOrder?: boolean;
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
  | "OFFER_NOT_PRESENTED"
  | "CONFIRMATION_REQUIRED"
  | "PASSENGER_DETAILS_REQUIRED"
  | "ALREADY_REBOOKED"
  | "BOOKING_CHECK_FAILED"
  | "ORDER_STATUS_UNKNOWN"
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
  updatedOptions?: RecoveryOption[]; // Set with CONFIRMATION_REQUIRED
  missingPassengerFields?: string[]; // Set with PASSENGER_DETAILS_REQUIRED
  oldTicketCancellation?: {
    attempted: boolean;
    status: "cancelled" | "failed" | "skipped";
    cancellationId?: string | null;
    refundAmount?: string | null;
    refundCurrency?: string | null;
    error?: string | null;
  } | null;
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
  source?: "supabase" | "memory";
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

/**
 * Duffel times are already local to the airport, so they are shown without conversion.
 */
function formatShortTime(iso: string): string {
  return iso.slice(0, 16).replace("T", " ");
}

/**
 * Makes "BA 1516", "BA1516" and "EK 0924", "EK924" comparable.
 */
function normalizeFlightNumber(flightNumber: string): string {
  return flightNumber
    .replace(/\s+/g, "")
    .toUpperCase()
    .replace(/^([A-Z0-9]{2})0+(?=\d)/, "$1");
}

function getSegmentFlightNumber(
  segment: RankableOffer["slices"][number]["segments"][number]
): string {
  return normalizeFlightNumber(
    `${segment.marketing_carrier.iata_code ?? ""}${segment.marketing_carrier_flight_number}`
  );
}

function isDisruptedFlight(offer: RankableOffer, ctx: NormalizedDisruptionContext): boolean {
  const disrupted = normalizeFlightNumber(ctx.flightNumber);
  return offer.slices.some((slice) =>
    slice.segments.some(
      (segment) =>
        getSegmentFlightNumber(segment) === disrupted &&
        segment.departing_at.slice(0, 10) === ctx.departureDate
    )
  );
}

function isOfferExpired(offer: { expires_at: string }): boolean {
  return Date.parse(offer.expires_at) <= Date.now();
}

/**
 * Checked bags per traveler on the original booking, included or paid for.
 */
function getBookedBags(order: BookedOrder): number {
  const paidForBags = order.flight.trueCost.mandatoryBagFee > 0;
  return Math.max(
    order.flight.checkedBagsIncluded,
    paidForBags ? Math.max(1, order.passenger.defaultCheckedBags) : 0
  );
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
      : "Traveler");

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
    checkedBags: Math.max(
      0,
      input.checkedBags ??
        (existingOrder ? getBookedBags(existingOrder) : savedProfile?.defaultCheckedBags ?? 0)
    ),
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
// Deterministic True-Cost Recovery Scoring & Top-2 Selection (FR-4.2)
// Formula: True-Cost = ΔFare + (Arrival Delay Hours × $50) + (Extra Stops × $75) + Cabin Downgrade Penalty
//          + (Missing Checked Bags × $35 per traveler)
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
  checkedBagsIncluded: number;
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

function getIncludedCarryOnBagsCount(offer: RankableOffer): number {
  let minIncluded = Infinity;
  for (const slice of offer.slices) {
    for (const seg of slice.segments) {
      for (const pax of seg.passengers) {
        const qty = (pax.baggages ?? [])
          .filter((b) => b.type === "carry_on")
          .reduce((sum, b) => sum + b.quantity, 0);
        if (qty < minIncluded) {
          minIncluded = qty;
        }
      }
    }
  }
  return Number.isFinite(minIncluded) ? minIncluded : 1;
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
  return !isOfferExpired(offer);
}

function getFareRules(offer: RankableOffer): RecoveryOption["fareRules"] {
  const change = offer.conditions.change_before_departure;
  const changeable = change?.allowed ?? false;
  return {
    refundable: offer.conditions.refund_before_departure?.allowed ?? false,
    changeable,
    changePenaltySummary: !changeable
      ? "Non-changeable fare"
      : change?.penalty_amount
        ? `Changeable (${change.penalty_amount} ${change.penalty_currency ?? offer.total_currency} fee)`
        : "Changeable (no airline fee)",
  };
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

    const checkedBags = getIncludedCheckedBagsCount(offer);
    const missingBags = Math.max(0, ctx.checkedBags - checkedBags);
    const missingBagCost = round2(missingBags * MISSING_BAG_COST_USD * ctx.passengerCount);

    const totalTrueCost = round2(
      fareDifference +
      missingBagCost +
      arrivalDelayCost +
      extraStopsCost +
      cabinDowngradePenalty
    );

    const rankScore = round2(
      rawFareDifference +
      missingBagCost +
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

    const carryOnBags = getIncludedCarryOnBagsCount(offer);
    const checkedLabel =
      checkedBags > 0
        ? `${checkedBags} Checked Bag${checkedBags > 1 ? "s" : ""} Included`
        : "0 Checked Bags";
    const includedLabel = `${carryOnBags} Carry-on + ${checkedLabel}`;
    const baggageIncluded =
      missingBags > 0
        ? `${includedLabel} (${missingBags} checked bag${missingBags > 1 ? "s" : ""} per traveler NOT included)`
        : includedLabel;

    const sameAirlineBonus =
      airlineIata.toUpperCase() === ctx.originalAirlineIata ? -120 : 0;
    const directBonus = stops === 0 ? -150 : 0;
    const cabinMatchBonus = cabinDowngradeTiers === 0 ? -80 : 0;
    const convenienceScore = round2(
      rankScore + directBonus + sameAirlineBonus + cabinMatchBonus
    );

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
      checkedBagsIncluded: checkedBags,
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
        missingBags,
        missingBagCost,
        totalTrueCost,
        rankScore,
      },
      convenienceScore,
      fareRules: getFareRules(offer),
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

  return selected.slice(0, 2).map(({ category, item }, idx) => {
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
      checkedBagsIncluded: item.checkedBagsIncluded,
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

const CATEGORY_LABELS_AR: Record<RecoveryCategory, string> = {
  "Fastest Arrival": "أسرع وصول",
  "Best Value": "أفضل قيمة",
  "Most Convenient": "الأنسب",
};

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

  const statusTextAr =
    ctx.status === "CANCELLED"
      ? "تم إلغاؤها"
      : ctx.status === "MISSED_CONNECTION"
        ? "فاتتك فيها رحلة المواصلة"
        : `تأخرت ${ctx.delayMinutes} دقيقة`;

  const optionReasons: Record<string, string> = {};
  for (const opt of options) {
    optionReasons[opt.offerId] = opt.aiRationale;
  }

  const lines = options.map(
    (o) =>
      `*${o.rank}. [${o.category}]* ${o.airline} (${o.flightNumber})\n` +
      `   • ${o.departure} ➔ ${o.arrival} (${o.stops === 0 ? "Direct" : `${o.stops} stop(s)`})\n` +
      `   • All-in: ${o.fareTotal} ${o.currency} (True-Cost: $${o.trueCost}) | ${o.baggageIncluded}`
  );

  const linesAr = options.map(
    (o) =>
      `*${o.rank}. [${CATEGORY_LABELS_AR[o.category]}]* ${o.airline} (${o.flightNumber})\n` +
      `   • ${o.departure} ➔ ${o.arrival} (${o.stops === 0 ? "مباشرة" : `${o.stops} توقف`})\n` +
      `   • الإجمالي: ${o.fareTotal} ${o.currency} | الشنط: ${o.checkedBagsIncluded > 0 ? `${o.checkedBagsIncluded} مشحونة + هاند باج` : "هاند باج فقط (0 شنط مشحونة)"}${o.costBreakdown.missingBags > 0 ? ` — ناقص ${o.costBreakdown.missingBags} شنطة مشحونة` : ""}`
  );
  const alertAr = [
    `مرحباً ${ctx.passengerName}، نبلغك أن رحلتك ${ctx.flightNumber} (${ctx.originIata} ➔ ${ctx.destinationIata}) ${statusTextAr}. جهزنا لك أفضل ${options.length === 2 ? "بديلين" : "البدائل"} لعدد ${ctx.passengerCount} مسافر:`,
    ...linesAr,
    "رد علي برقم الخيار (1 أو 2) للمراجعة والتأكيد. ما راح يتم أي حجز قبل موافقتك.",
  ].join("\n");

  return {
    reasoningSummary: `Selected top ${options.length} Duffel Sandbox alternatives for ${ctx.passengerCount} passenger(s) on ${ctx.originIata}➔${ctx.destinationIata} optimizing arrival speed, True-Cost impact, and cabin/routing convenience.`,
    passengerAlert:
      ctx.language === "ar"
        ? alertAr
        : `Hi ${ctx.passengerName}, your flight ${ctx.flightNumber} (${ctx.originIata}➔${ctx.destinationIata}) ${statusText}. Here are the Top ${options.length} replacement options for ${ctx.passengerCount} traveler(s):\n${lines.join("\n")}\nReply with 1 or 2 to review and confirm. Nothing will be booked without your explicit confirmation.`,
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
  - Say that all ${ctx.passengerCount} passenger(s) will travel together on one new booking.
- Never say the current booking number (PNR) stays the same. Rebooking creates a new PNR.
- Nothing is booked yet. The passenger must choose and confirm an option first.
- If baggageIncluded says a checked bag is NOT included, mention it.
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
      const remembered = memoryDisruptionStore.get(disruptionEventId)?.context;
      return {
        source: "supabase",
        context: {
          disruptionEventId: data.id,
          orderId: data.order_id,
          duffelOrderId: data.duffel_order_id,
          originalPnr: data.original_pnr,
          flightNumber: data.flight_number,
          originIata: data.origin_iata,
          destinationIata: data.destination_iata,
          departureDate: data.departure_date,
          scheduledArrivalTime: remembered?.scheduledArrivalTime ?? null,
          status: data.status,
          delayMinutes: data.delay_minutes,
          passengerName: data.passenger_name ?? "Passenger",
          phoneNumber: remembered?.phoneNumber ?? null,
          passengerCount: data.passenger_count ?? 1,
          cabinClass: normalizeCabinClass(data.cabin_class),
          checkedBags: remembered?.checkedBags ?? 0,
          originalFare: Number(data.original_fare ?? 0),
          originalCurrency: data.original_currency ?? "USD",
          originalStops: remembered?.originalStops ?? 0,
          originalAirlineIata:
            String(data.flight_number || "")
              .replace(/\s+/g, "")
              .slice(0, 2)
              .toUpperCase() || "EK",
          language: remembered?.language ?? "en",
          simulateZeroAlternatives: false,
          savedProfile: remembered?.savedProfile ?? null,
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

  const inMemory = memoryDisruptionStore.get(disruptionEventId);
  return inMemory ? { ...inMemory, source: "memory" } : null;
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

async function sendDisruptionWhatsAppAlert(
  phoneNumber: string | null,
  body: string,
  logs: string[],
  startMs: number
): Promise<SendWhatsAppResult> {
  if (!phoneNumber?.trim()) {
    logStep(
      logs,
      startMs,
      "ℹ️ No passenger phone number on disruption event; skipped WhatsApp alert."
    );
    return {
      sent: false,
      to: "",
      skippedReason: "Missing passenger phone number.",
    };
  }

  try {
    const result = await withTimeout(
      sendWhatsAppNotification(phoneNumber, body),
      3000,
      "WhatsApp alert"
    );
    if (result.sent) {
      logStep(
        logs,
        startMs,
        `📲 Proactive WhatsApp alert sent to ${result.to}${result.messageSid ? ` (sid=${result.messageSid})` : ""}.`
      );
    } else {
      logStep(
        logs,
        startMs,
        `ℹ️ Proactive WhatsApp alert skipped: ${result.skippedReason ?? result.error ?? "provider not configured"}.`
      );
    }
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logStep(logs, startMs, `⚠️ Proactive WhatsApp alert failed gracefully: ${msg}`);
    return {
      sent: false,
      to: normalizeWhatsAppNumber(phoneNumber),
      error: msg,
    };
  }
}

async function persistPendingWhatsAppDisruptionSession(
  ctx: NormalizedDisruptionContext,
  logs: string[],
  startMs: number
): Promise<void> {
  if (!ctx.phoneNumber?.trim()) return;
  try {
    const normalized = normalizeWhatsAppNumber(ctx.phoneNumber);
    const session = await withTimeout(
      getOrCreateSession(normalized),
      1500,
      "Supabase session load"
    );
    session.activeAgent = "disruption_agent";
    session.activeCheckoutSessionId = `disr:${ctx.disruptionEventId}`;
    if (ctx.orderId) session.latestOrderId = ctx.orderId;
    await withTimeout(upsertSession(session), 1500, "Supabase session save");
    logStep(
      logs,
      startMs,
      `💾 Saved pending WhatsApp disruption session (${ctx.disruptionEventId}).`
    );
  } catch (err) {
    logStep(
      logs,
      startMs,
      `⚠️ Could not save WhatsApp disruption session: ${err instanceof Error ? err.message : String(err)}`
    );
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

  const top3Options = scoreAndSelectTop3Offers(
    rawOffers.filter((offer) => !isDisruptedFlight(offer, ctx)),
    ctx
  );

  // FR-4.4: Zero alternatives or Duffel API timeout/failure -> Escalation & Refund/Voucher guidance
  if (top3Options.length === 0) {
    const escalationReason = duffelError
      ? `Duffel recovery search failed or timed out: ${duffelError}`
      : `No valid replacement flights available within 24 hours for ${ctx.originIata} ➔ ${ctx.destinationIata} (${ctx.passengerCount} pax).`;

    const recommendedAction =
      ctx.status === "CANCELLED"
        ? "Eligible for full airline involuntary refund or travel voucher under passenger protection rules. Human concierge escalation flagged."
        : "No same-day/24h rebooking inventory found. Flagged for priority human concierge desk & airline re-protection voucher.";

    const escalationAlert = ctx.language === "ar"
      ? `مرحباً ${ctx.passengerName}، رحلتك ${ctx.flightNumber} (${ctx.originIata} - ${ctx.destinationIata}) تأثرت بتغيير كبير، ولم نجد رحلات بديلة متاحة خلال 24 ساعة (عدد المسافرين: ${ctx.passengerCount}). حوّلنا طلبك إلى فريق خدمة العملاء لمتابعة الاسترداد أو إيجاد بديل.`
      : `Hi ${ctx.passengerName}, your flight ${ctx.flightNumber} (${ctx.originIata}➔${ctx.destinationIata}) encountered a major disruption and no automated Duffel rebooking inventory is currently available within 24 hours for ${ctx.passengerCount} traveler(s). Our human concierge team has been alerted to process an involuntary refund, travel voucher, or interline re-protection for you immediately.`;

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

    const whatsappDelivery = await sendDisruptionWhatsAppAlert(
      ctx.phoneNumber,
      escalationAlert,
      logs,
      startMs
    );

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
      whatsappDelivery,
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

  const whatsappDelivery = await sendDisruptionWhatsAppAlert(
    ctx.phoneNumber,
    copy.passengerAlert,
    logs,
    startMs
  );
  if (whatsappDelivery.sent) {
    await persistPendingWhatsAppDisruptionSession(ctx, logs, startMs);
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
    whatsappDelivery,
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

type RebookingPassengerInput = NonNullable<ConfirmRebookingInput["passengers"]>[number];

/**
 * Builds Duffel passengers from supplied details and the lead traveler's saved profile.
 * Nothing is invented: every detail we do not have is listed in `missing`. Companions may
 * share the lead traveler's email and phone number as their contact.
 */
function buildDuffelPassengers(
  offer: RankableOffer,
  leadProfile: SavedProfile | null,
  supplied: RebookingPassengerInput[] = []
): { passengers: DuffelCreateOrderPassengers; missing: string[] } {
  const missing: string[] = [];
  const contactEmail = supplied[0]?.email?.trim() || leadProfile?.email || "";
  const contactPhone = supplied[0]?.phoneNumber?.trim() || leadProfile?.phoneNumber || "";

  const passengers = offer.passengers.map((offerPax, idx) => {
    const given = supplied[idx];
    const saved = idx === 0 ? leadProfile : null;
    const title = given?.title ?? saved?.title;
    const phone = (given?.phoneNumber?.trim() || contactPhone).replace(/^whatsapp:/i, "");
    const details = {
      title: title ?? "",
      givenName: given?.givenName?.trim() || saved?.givenName || "",
      familyName: given?.familyName?.trim() || saved?.familyName || "",
      dateOfBirth: given?.dateOfBirth?.trim() || saved?.dateOfBirth || "",
      email: given?.email?.trim() || contactEmail,
      phoneNumber: phone,
    };
    const passport = {
      passportNumber: given?.passportNumber?.trim() || saved?.passportNumber || "",
      passportExpiry: given?.passportExpiry?.trim() || saved?.passportExpiry || "",
      nationality: given?.nationality?.trim() || saved?.nationality || "",
    };

    const required = offer.passenger_identity_documents_required
      ? { ...details, ...passport }
      : details;
    for (const [field, value] of Object.entries(required)) {
      if (!value) missing.push(`Passenger ${idx + 1}: ${field}`);
    }

    const passenger: DuffelCreateOrderPassengers[number] = {
      id: offerPax.id,
      title: title ?? "mr",
      gender: given?.gender ?? saved?.gender ?? (title === "mr" ? "m" : "f"),
      given_name: details.givenName,
      family_name: details.familyName,
      born_on: details.dateOfBirth,
      email: details.email,
      phone_number: phone.startsWith("+") ? phone : `+${phone}`,
    };
    if (offer.passenger_identity_documents_required) {
      passenger.identity_documents = [
        {
          type: "passport",
          unique_identifier: passport.passportNumber,
          issuing_country_code: passport.nationality.toUpperCase(),
          expires_on: passport.passportExpiry,
        },
      ];
    }
    return passenger;
  });

  return { passengers, missing };
}

/**
 * Applies a fresh price to an option for the same flight.
 */
function repriceOption(option: RecoveryOption, offer: RankableOffer): RecoveryOption {
  const old = option.costBreakdown;
  const offerFare = round2(Number(offer.total_amount));
  const rawFareDifference = round2(offerFare - old.originalFare);
  const fareDifference = Math.max(0, rawFareDifference);
  const totalTrueCost = round2(old.totalTrueCost - old.fareDifference + fareDifference);

  return {
    ...option,
    id: offer.id,
    offerId: offer.id,
    offerExpiresAt: offer.expires_at,
    fareTotal: offerFare,
    currency: offer.total_currency,
    trueCost: totalTrueCost,
    costBreakdown: {
      ...old,
      offerFare,
      currency: offer.total_currency,
      fareDifference,
      rawFareDifference,
      totalTrueCost,
      rankScore: round2(old.rankScore - old.rawFareDifference + rawFareDifference),
    },
    fareRules: getFareRules(offer),
  };
}

function isDeepEqualCanonical(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, idx) => isDeepEqualCanonical(item, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(recB, k) &&
        recB[k] !== undefined &&
        isDeepEqualCanonical(recA[k], recB[k])
    );
  }
  return false;
}

function isSameDeal(a: RecoveryOption, b: RecoveryOption): boolean {
  return (
    a.fareTotal === b.fareTotal &&
    a.currency === b.currency &&
    isDeepEqualCanonical(a.fareRules, b.fareRules)
  );
}

function isSameFlight(offer: RankableOffer, option: RecoveryOption): boolean {
  const segments = offer.slices[0].segments;
  const first = segments[0];
  return (
    getSegmentFlightNumber(first) === normalizeFlightNumber(option.flightNumber) &&
    first.departing_at === option.departureIso &&
    segments[segments.length - 1].arriving_at === option.arrivalIso &&
    segments.length - 1 === option.stops &&
    normalizeCabinClass(first.passengers[0]?.cabin_class) === option.cabinClass &&
    getIncludedCheckedBagsCount(offer) >= (option.checkedBagsIncluded ?? 0)
  );
}

/**
 * Saves the options the traveler must choose from next, unless a rebooking already started.
 */
async function saveUpdatedOptions(
  record: StoredDisruptionRecord,
  options: RecoveryOption[]
): Promise<void> {
  const eventId = record.context.disruptionEventId;
  if (record.source === "supabase") {
    const { error } = await withTimeout(
      Promise.resolve(
        getSupabaseClient()
          .from("disruption_events")
          .update({ ranked_options: options, updated_at: new Date().toISOString() })
          .eq("id", eventId)
          .eq("recovery_status", "options_presented")
      ),
      SUPABASE_WRITE_TIMEOUT_MS,
      "Supabase updated options"
    );
    if (error) throw new Error(`Could not save the updated options: ${error.message}`);
  }
  const inMemory = memoryDisruptionStore.get(eventId);
  if (inMemory) inMemory.options = options;
}

/**
 * Moves a row from one status to another only if nobody changed it first.
 */
async function switchStatus(
  table: "disruption_events" | "orders",
  id: string,
  from: string,
  to: string
): Promise<boolean> {
  const column = table === "orders" ? "status" : "recovery_status";
  const { data, error } = await withTimeout(
    Promise.resolve(
      getSupabaseClient()
        .from(table)
        .update({ [column]: to })
        .eq("id", id)
        .eq(column, from)
        .select("id")
    ),
    SUPABASE_WRITE_TIMEOUT_MS,
    `Supabase ${table} status update`
  );
  if (error) throw new Error(`Supabase ${table} status update failed: ${error.message}`);
  return (data ?? []).length === 1;
}

async function switchEventStatus(
  record: StoredDisruptionRecord,
  from: RecoveryStatus,
  to: RecoveryStatus
): Promise<boolean> {
  const eventId = record.context.disruptionEventId;
  const inMemory = memoryDisruptionStore.get(eventId);
  if (record.source === "supabase") {
    if (!(await switchStatus("disruption_events", eventId, from, to))) return false;
  } else if (inMemory?.recoveryStatus !== from) {
    return false;
  }
  if (inMemory) inMemory.recoveryStatus = to;
  return true;
}

/**
 * Reserves the disruption event and the original order before ordering, so two clicks or
 * two events for the same booking cannot both buy a ticket. Returns false if already taken.
 */
async function claimRebooking(
  record: StoredDisruptionRecord,
  order: BookedOrder | null
): Promise<boolean> {
  if (!(await switchEventStatus(record, "options_presented", "rebooked"))) return false;
  if (!order || (await switchStatus("orders", order.id, order.status, "rebooked"))) return true;
  await switchEventStatus(record, "rebooked", "options_presented");
  return false;
}

async function releaseRebooking(
  record: StoredDisruptionRecord,
  order: BookedOrder | null
): Promise<void> {
  if (order) await switchStatus("orders", order.id, "rebooked", order.status);
  await switchEventStatus(record, "rebooked", "options_presented");
}

/**
 * After a timeout, checks whether Duffel created the order anyway.
 */
async function findOrderForEvent(disruptionEventId: string) {
  try {
    const { data } = await withTimeout(
      getDuffelClient().orders.list({ limit: 50 }),
      DUFFEL_SEARCH_TIMEOUT_MS,
      "Duffel orders.list"
    );
    return (
      data.find((order) => order.metadata?.disruption_event_id === disruptionEventId) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * Books the option the traveler confirmed, at the price they saw. If the price, fare rules
 * or flight changed, nothing is booked and the updated options need a new confirmation.
 */
export async function confirmDisruptionRebooking(
  input: ConfirmRebookingInput
): Promise<ConfirmRebookingResult> {
  const startMs = Date.now();
  const logs: string[] = [];
  const rebookingId = `rebk_${crypto.randomUUID().slice(0, 12)}`;

  const record = await fetchDisruptionEventById(input.disruptionEventId);
  const ctx = record?.context;
  const selected = record?.options.find((o) => o.offerId === input.offerId);
  let expiredRefreshed = false;

  const buildResult = (
    code: ConfirmRebookingResult["code"],
    message: string,
    extra: Partial<ConfirmRebookingResult> = {}
  ): ConfirmRebookingResult => {
    const success = code === "REBOOKED" || code === "REBOOKED_AFTER_REFRESH";
    logStep(logs, startMs, `${success ? "✅" : "⚠️"} ${message}`);
    return {
      success,
      code,
      rebookingId,
      disruptionEventId: input.disruptionEventId,
      duffelOrderId: null,
      newPnr: null,
      airline: selected?.airline ?? null,
      flightNumber: selected?.flightNumber ?? null,
      originIata: ctx?.originIata ?? null,
      destinationIata: ctx?.destinationIata ?? null,
      departureIso: null,
      arrivalIso: null,
      passengerCount: ctx?.passengerCount ?? 1,
      totalPaid: null,
      currency: null,
      expiredRefreshed,
      originalOfferId: input.offerId,
      executedOfferId: null,
      message,
      supabasePersisted: false,
      supabaseWarning: null,
      latencyMs: Date.now() - startMs,
      logs,
      ...extra,
    };
  };

  if (!record || !ctx) {
    return buildResult(
      "DISRUPTION_NOT_FOUND",
      `Disruption event '${input.disruptionEventId}' was not found.`
    );
  }
  if (record.recoveryStatus !== "options_presented") {
    return buildResult(
      "ALREADY_REBOOKED",
      `This disruption is no longer open for rebooking (status: ${record.recoveryStatus}).`
    );
  }
  if (!selected) {
    return buildResult(
      "OFFER_NOT_PRESENTED",
      "This offer is not one of the options shown to the traveler."
    );
  }

  logStep(
    logs,
    startMs,
    `🎟️ 1-Tap Rebooking requested for ${ctx.disruptionEventId} | Offer=${input.offerId} | Group Size=${ctx.passengerCount}.`
  );

  let originalOrder: BookedOrder | null = null;
  if (ctx.orderId) {
    try {
      originalOrder = await withTimeout(
        getBookedOrderById(ctx.orderId),
        SUPABASE_WRITE_TIMEOUT_MS,
        "Supabase order lookup"
      );
    } catch (err) {
      return buildResult(
        "BOOKING_CHECK_FAILED",
        `Could not check the original booking, so nothing was booked: ${formatDuffelError(err)}`
      );
    }
  }
  if (originalOrder?.status === "rebooked" || originalOrder?.status === "cancelled") {
    return buildResult(
      "ALREADY_REBOOKED",
      `The original booking is already ${originalOrder.status}.`
    );
  }

  if (originalOrder) {
    ctx.checkedBags = Math.max(ctx.checkedBags, getBookedBags(originalOrder));
  }

  const saveAudit = (
    status: "confirmed" | "expired_refreshed" | "expired_failed" | "failed",
    extra: Partial<Parameters<typeof persistRebookingAuditToSupabase>[0]> = {}
  ) =>
    persistRebookingAuditToSupabase({
      rebookingId,
      disruptionEventId: ctx.disruptionEventId,
      selectedOfferId: input.offerId,
      replacementOfferId: null,
      duffelOrderId: null,
      newPnr: null,
      airlineName: selected.airline,
      flightNumber: selected.flightNumber,
      originIata: ctx.originIata,
      destinationIata: ctx.destinationIata,
      passengerCount: ctx.passengerCount,
      passengers: [],
      totalPaid: null,
      currency: null,
      trueCost: selected.trueCost,
      categoryLabel: selected.category,
      status,
      errorMessage: null,
      latencyMs: Date.now() - startMs,
      ...extra,
    });

  // Step 1: Read the live offer, or find the same flight again if it expired
  const duffel = getDuffelClient();
  let activeOffer: RankableOffer | null = null;
  try {
    if (!input.simulateExpiredOffer) {
      const { data } = await withTimeout(
        duffel.offers.get(input.offerId),
        DUFFEL_OFFER_GET_TIMEOUT_MS,
        "Duffel offers.get"
      );
      if (data.passengers.length !== ctx.passengerCount) {
        return buildResult(
          "PASSENGER_COUNT_MISMATCH",
          `Group integrity check failed: offer has ${data.passengers.length} passenger(s), expected ${ctx.passengerCount}.`
        );
      }
      if (!isOfferExpired(data)) activeOffer = data;
    }
  } catch (err) {
    if (!isOfferExpiredError(err)) {
      const errMsg = formatDuffelError(err);
      const audit = await saveAudit("failed", { errorMessage: errMsg });
      return buildResult("DUFFEL_ORDER_FAILED", `Could not verify offer: ${errMsg}`, {
        supabasePersisted: audit.persisted,
        supabaseWarning: audit.warning,
      });
    }
  }

  if (!activeOffer) {
    // FR-4.4: Offer expired -> re-query, but never switch flight or price without approval
    logStep(logs, startMs, `⏳ Offer ${input.offerId} expired. Searching live Duffel inventory again...`);
    let offers: RankableOffer[];
    try {
      const search = await searchDuffelReplacementOffers(
        ctx.originIata,
        ctx.destinationIata,
        ctx.departureDate,
        ctx.passengerCount,
        ctx.cabinClass
      );
      offers = search.offers.filter((o) => isFreshDuffelOffer(o, ctx.passengerCount));
    } catch (err) {
      return buildResult(
        "OFFER_EXPIRED_NO_REPLACEMENT",
        `Offer expired and refresh failed: ${formatDuffelError(err)}`
      );
    }

    const sameFlight = offers
      .filter((o) => isSameFlight(o, selected))
      .sort((a, b) => Number(a.total_amount) - Number(b.total_amount));
    activeOffer =
      sameFlight.find((o) => isSameDeal(repriceOption(selected, o), selected)) ??
      sameFlight[0] ??
      null;

    if (!activeOffer) {
      const updatedOptions = scoreAndSelectTop3Offers(
        offers.filter((o) => !isDisruptedFlight(o, ctx)),
        ctx
      );
      if (updatedOptions.length === 0) {
        const msg = "The selected offer expired and no live replacement flight was found.";
        const audit = await saveAudit("expired_failed", { errorMessage: msg });
        return buildResult("OFFER_EXPIRED_NO_REPLACEMENT", msg, {
          supabasePersisted: audit.persisted,
          supabaseWarning: audit.warning,
        });
      }
      await saveUpdatedOptions(record, updatedOptions);
      return buildResult(
        "CONFIRMATION_REQUIRED",
        `${selected.airline} ${selected.flightNumber} is no longer available. Nothing was booked; please choose one of the updated options.`,
        { updatedOptions }
      );
    }

    // Duffel's search price can differ from the live price, so read the offer again
    try {
      const { data } = await withTimeout(
        duffel.offers.get(activeOffer.id),
        DUFFEL_OFFER_GET_TIMEOUT_MS,
        "Duffel offers.get"
      );
      activeOffer = data;
    } catch (err) {
      return buildResult(
        "OFFER_EXPIRED_NO_REPLACEMENT",
        `Offer expired and refresh failed: ${formatDuffelError(err)}`
      );
    }
    expiredRefreshed = true;
  }

  const current = repriceOption(selected, activeOffer);
  if (!isSameDeal(current, selected)) {
    await saveUpdatedOptions(
      record,
      record.options.map((o) => (o === selected ? current : o))
    );
    const change =
      current.fareTotal === selected.fareTotal && current.currency === selected.currency
        ? "The fare rules changed"
        : `The price changed from ${selected.fareTotal} ${selected.currency} to ${current.fareTotal} ${current.currency}`;
    return buildResult(
      "CONFIRMATION_REQUIRED",
      `${change} for ${selected.airline} ${selected.flightNumber}. Nothing was booked; please confirm again to accept.`,
      { updatedOptions: [current] }
    );
  }

  // Step 2: Collect real passenger details
  const { passengers, missing } = buildDuffelPassengers(
    activeOffer,
    originalOrder?.passenger ?? ctx.savedProfile,
    input.passengers
  );
  if (missing.length > 0) {
    return buildResult(
      "PASSENGER_DETAILS_REQUIRED",
      `Nothing was booked. Missing details: ${missing.join(", ")}.`,
      { missingPassengerFields: missing }
    );
  }

  // Step 3: Reserve this rebooking, then create exactly one Duffel order
  try {
    if (!(await claimRebooking(record, originalOrder))) {
      return buildResult("ALREADY_REBOOKED", "This booking is already being rebooked.");
    }
  } catch (err) {
    return buildResult(
      "BOOKING_CHECK_FAILED",
      `Could not reserve this rebooking, so nothing was booked: ${formatDuffelError(err)}`
    );
  }

  let order: Awaited<ReturnType<typeof findOrderForEvent>>;
  try {
    const response = await withTimeout(
      duffel.orders.create({
        type: "instant",
        selected_offers: [activeOffer.id],
        passengers,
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
    order = response.data;
  } catch (err) {
    const errMsg = formatDuffelError(err);
    const { status } = getDuffelErrorInfo(err);
    const wasRejected = status !== null && status < 500;
    order = wasRejected ? null : await findOrderForEvent(ctx.disruptionEventId);

    if (!order) {
      const audit = await saveAudit("failed", {
        replacementOfferId: expiredRefreshed ? activeOffer.id : null,
        passengers,
        currency: activeOffer.total_currency,
        errorMessage: errMsg,
      });
      const auditInfo = {
        executedOfferId: activeOffer.id,
        supabasePersisted: audit.persisted,
        supabaseWarning: audit.warning,
      };
      try {
        if (wasRejected) await releaseRebooking(record, originalOrder);
        else await switchEventStatus(record, "rebooked", "escalation_required");
      } catch (releaseErr) {
        logStep(logs, startMs, `⚠️ ${formatDuffelError(releaseErr)}`);
      }
      return wasRejected
        ? buildResult("DUFFEL_ORDER_FAILED", `Duffel rejected the order: ${errMsg}`, auditInfo)
        : buildResult(
            "ORDER_STATUS_UNKNOWN",
            `Duffel did not confirm whether the ticket was issued (${errMsg}). Further attempts are blocked until a person checks Duffel for ${ctx.disruptionEventId}.`,
            auditInfo
          );
    }
  }

  // Step 4: Record the new booking
  const segments = order.slices[0]?.segments ?? [];
  const firstSeg = segments[0];
  const lastSeg = segments[segments.length - 1];
  const totalPaid = round2(Number(order.total_amount));
  logStep(
    logs,
    startMs,
    `🎫 Issued Duffel Sandbox Order ${order.id} | PNR=${order.booking_reference} | ${order.passengers.length} pax | ${totalPaid} ${order.total_currency}.`
  );

  const audit = await saveAudit(expiredRefreshed ? "expired_refreshed" : "confirmed", {
    replacementOfferId: expiredRefreshed ? activeOffer.id : null,
    duffelOrderId: order.id,
    newPnr: order.booking_reference,
    passengers,
    totalPaid,
    currency: order.total_currency,
  });
  if (audit.warning) logStep(logs, startMs, `⚠️ ${audit.warning}`);

  let orderWarning: string | null = null;
  if (originalOrder) {
    try {
      await saveBookedOrder({
        id: `ord_local_${crypto.randomUUID()}`,
        duffelOrderId: order.id,
        bookingReferencePNR: order.booking_reference,
        phoneNumber: originalOrder.phoneNumber,
        passenger: originalOrder.passenger,
        flight: toRankedFlight(current, totalPaid),
        totalPaid,
        currency: order.total_currency,
        status: "confirmed",
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      orderWarning = `Ticket issued, but the new booking was not saved to orders: ${formatDuffelError(err)}`;
      logStep(logs, startMs, `⚠️ ${orderWarning}`);
    }
  }

  // Step 5: Safe old-ticket cancellation ONLY after new order is created, saved, and explicitly authorized
  let oldTicketCancellation: ConfirmRebookingResult["oldTicketCancellation"] = null;
  const oldDuffelOrderId = originalOrder?.duffelOrderId ?? ctx.duffelOrderId;
  if (
    input.cancelOldOrder === true &&
    !orderWarning &&
    oldDuffelOrderId &&
    oldDuffelOrderId !== order.id
  ) {
    try {
      const quote = await withTimeout(
        duffel.orderCancellations.create({ order_id: oldDuffelOrderId }),
        5000,
        "Duffel orderCancellations.create"
      );
      const confirmedCancel = await withTimeout(
        duffel.orderCancellations.confirm(quote.data.id),
        5000,
        "Duffel orderCancellations.confirm"
      );
      oldTicketCancellation = {
        attempted: true,
        status: "cancelled",
        cancellationId: confirmedCancel.data.id,
        refundAmount: confirmedCancel.data.refund_amount,
        refundCurrency: confirmedCancel.data.refund_currency,
        error: null,
      };
      logStep(
        logs,
        startMs,
        `🧾 Cancelled old Duffel order ${oldDuffelOrderId} (cancelId=${confirmedCancel.data.id}, refund=${confirmedCancel.data.refund_amount} ${confirmedCancel.data.refund_currency}).`
      );
    } catch (cancelErr) {
      const cancelMsg = formatDuffelError(cancelErr);
      oldTicketCancellation = {
        attempted: true,
        status: "failed",
        cancellationId: null,
        refundAmount: null,
        refundCurrency: null,
        error: cancelMsg,
      };
      logStep(
        logs,
        startMs,
        `⚠️ Old ticket (${oldDuffelOrderId}) could not be cancelled automatically (${cancelMsg}); new PNR ${order.booking_reference} remains confirmed.`
      );
      if (audit.persisted) {
        try {
          await withTimeout(
            Promise.resolve(
              getSupabaseClient()
                .from("disruption_rebookings")
                .update({ error_message: `old_ticket_cancel_failed: ${cancelMsg}` })
                .eq("id", rebookingId)
            ),
            2000,
            "Supabase cancel note update"
          );
        } catch {
          // Non-fatal: already recorded in logs
        }
      }
    }
  } else if (input.cancelOldOrder === true && oldDuffelOrderId) {
    oldTicketCancellation = {
      attempted: false,
      status: "skipped",
      error: orderWarning ?? "Old order matches new order.",
    };
  }

  const cancelNote =
    oldTicketCancellation?.status === "cancelled"
      ? ` Old ticket cancelled (refund: ${oldTicketCancellation.refundAmount ?? "0"} ${oldTicketCancellation.refundCurrency ?? order.total_currency}).`
      : oldTicketCancellation?.status === "failed"
        ? ` Note: automatic cancellation of old ticket ${oldDuffelOrderId} failed (${oldTicketCancellation.error}); please cancel it manually or request airline refund.`
        : "";

  return buildResult(
    expiredRefreshed ? "REBOOKED_AFTER_REFRESH" : "REBOOKED",
    `Confirmed PNR ${order.booking_reference} on ${selected.airline} (${selected.flightNumber}) for ${order.passengers.length} passenger(s).${cancelNote}`,
    {
      duffelOrderId: order.id,
      newPnr: order.booking_reference,
      departureIso: firstSeg?.departing_at ?? null,
      arrivalIso: lastSeg?.arriving_at ?? null,
      passengerCount: order.passengers.length,
      totalPaid,
      currency: order.total_currency,
      executedOfferId: activeOffer.id,
      oldTicketCancellation,
      supabasePersisted: audit.persisted,
      supabaseWarning: audit.warning ?? orderWarning,
    }
  );
}

function toRankedFlight(option: RecoveryOption, totalPaid: number): RankedFlight {
  return {
    rank: 1,
    offerId: option.offerId,
    offerExpiresAt: option.offerExpiresAt,
    airlineName: option.airline,
    airlineIata: option.airlineIata,
    flightNumber: normalizeFlightNumber(option.flightNumber),
    originIata: option.originIata,
    destinationIata: option.destinationIata,
    departureTime: option.departureIso,
    arrivalTime: option.arrivalIso,
    durationMinutes: option.durationMinutes,
    stops: option.stops,
    checkedBagsIncluded: option.checkedBagsIncluded ?? 0,
    fareRules: option.fareRules,
    trueCost: {
      currency: option.currency,
      baseFare: totalPaid,
      mandatoryBagFee: 0,
      layoverPenaltyScore: 0,
      conciergeFee: 0,
      totalTrueCost: totalPaid,
    },
    rankScore: totalPaid,
  };
}

// ---------------------------------------------------------------------------
// WhatsApp Inbound Reply Handler (Hard Safety Wall Across Turns)
// ---------------------------------------------------------------------------
const DISRUPTION_CANCEL_PATTERN =
  /^(cancel|stop|no|nevermind|never mind|skip|ignore|إلغاء|الغاء|لا|تجاهل|خلاص)$/i;
const DISRUPTION_CONFIRM_PATTERN =
  /^(confirm|yes|ok|okay|proceed|accept|book|book it|confirm rebooking|نعم|اكد|أكد|تأكيد|تاكيد|تم|موافق|ابشر|احجز|يلا)$/i;

function parsePendingDisruptionMarker(marker: string | null): {
  disruptionEventId: string | null;
  pendingOfferId: string | null;
} {
  if (!marker || !marker.startsWith("disr:")) {
    return { disruptionEventId: null, pendingOfferId: null };
  }
  const [, eventId, offerId] = marker.split(":");
  return {
    disruptionEventId: eventId || null,
    pendingOfferId: offerId || null,
  };
}

function pickDisruptionOptionFromMessage(
  options: RecoveryOption[],
  userMessage: string
): RecoveryOption | null {
  const trimmed = userMessage.trim();
  const normalized = trimmed.replace(/[١]/g, "1").replace(/[٢]/g, "2");
  if (/^(?:option\s*)?1$/i.test(normalized) || /(?:الخيار|خيار|رقم)\s*1\b|الأول|الاول/i.test(normalized)) {
    return options[0] ?? null;
  }
  if (/^(?:option\s*)?2$/i.test(normalized) || /(?:الخيار|خيار|رقم)\s*2\b|الثاني|الثانى/i.test(normalized)) {
    return options[1] ?? null;
  }
  const upper = trimmed.toUpperCase();
  return (
    options.find(
      (o) =>
        trimmed.includes(o.offerId) ||
        upper.includes(o.flightNumber.toUpperCase())
    ) ?? null
  );
}

function formatOptionReviewReply(opt: RecoveryOption, isAr: boolean): string {
  if (isAr) {
    const stopsAr = opt.stops === 0 ? "مباشرة" : `${opt.stops} توقف`;
    const bagsAr =
      opt.checkedBagsIncluded > 0
        ? `${opt.checkedBagsIncluded} شنطة مشحونة + هاند باج`
        : "هاند باج فقط (0 شنط مشحونة)";
    const missingAr =
      opt.costBreakdown.missingBags > 0
        ? `\n⚠️ تنبيه: هذا الخيار ينقصه ${opt.costBreakdown.missingBags} شنطة مشحونة مقارنة بحجزك الأصلي.`
        : "";
    const rulesAr = opt.fareRules.changeable
      ? "قابلة للتعديل"
      : "غير قابلة للتعديل";
    return (
      `مراجعة الخيار ${opt.rank}: ${opt.airline} (${opt.flightNumber})\n` +
      `• المسار: ${opt.originIata} ➔ ${opt.destinationIata} (${stopsAr})\n` +
      `• الموعد: ${opt.departure} ➔ ${opt.arrival}\n` +
      `• السعر الإجمالي: ${opt.fareTotal} ${opt.currency}\n` +
      `• الأمتعة: ${bagsAr}${missingAr}\n` +
      `• الشروط: ${rulesAr}\n\n` +
      `لإتمام الحجز الجديد وإلغاء التذكرة القديمة، رد بكلمة *نعم* أو *تأكيد* (لن يتم خصم أو حجز أي شيء قبل موافقتك).`
    );
  }

  return (
    `Review Option ${opt.rank}: ${opt.airline} (${opt.flightNumber})\n` +
    `• Route: ${opt.originIata} ➔ ${opt.destinationIata} (${opt.stops === 0 ? "Direct" : `${opt.stops} stop(s)`})\n` +
    `• Time: ${opt.departure} ➔ ${opt.arrival}\n` +
    `• All-in Price: ${opt.fareTotal} ${opt.currency}\n` +
    `• Baggage: ${opt.baggageIncluded}\n` +
    `• Fare Rules: ${opt.fareRules.changePenaltySummary}\n\n` +
    `Reply *CONFIRM* (or *YES*) to book this replacement and cancel your old disrupted ticket. Nothing is booked until you confirm.`
  );
}

export async function handleDisruptionWhatsAppReply(
  session: AgentSessionState,
  userMessage: string
): Promise<{
  reply: string;
  handled: boolean;
  rebookResult?: ConfirmRebookingResult;
}> {
  const { disruptionEventId, pendingOfferId } = parsePendingDisruptionMarker(
    session.activeCheckoutSessionId
  );
  if (!disruptionEventId) {
    session.activeAgent = "search_agent";
    await upsertSession(session);
    return { handled: false, reply: "" };
  }

  const record = await fetchDisruptionEventById(disruptionEventId);
  if (!record || record.recoveryStatus !== "options_presented" || record.options.length === 0) {
    session.activeAgent = "search_agent";
    session.activeCheckoutSessionId = null;
    await upsertSession(session);
    return { handled: false, reply: "" };
  }

  const isAr =
    /[\u0600-\u06FF]/.test(userMessage) ||
    session.language === "ar" ||
    record.context.language === "ar";
  const trimmed = userMessage.trim();

  if (DISRUPTION_CANCEL_PATTERN.test(trimmed)) {
    session.activeAgent = "search_agent";
    session.activeCheckoutSessionId = null;
    await upsertSession(session);
    return {
      handled: true,
      reply: isAr
        ? "تم الإلغاء، ما حجزنا أي بديل وما تغير حجزك الحالي. إذا بغيت مساعدة ثانية أخبرني."
        : "No problem — nothing was booked and your current reservation was left untouched. Let me know if you need anything else.",
    };
  }

  // Step 1: Select Option 1 or Option 2 -> stage for explicit confirmation (Hard Safety Wall)
  const pickedOption = pickDisruptionOptionFromMessage(record.options, trimmed);
  if (pickedOption) {
    session.activeAgent = "disruption_agent";
    session.activeCheckoutSessionId = `disr:${disruptionEventId}:${pickedOption.offerId}`;
    await upsertSession(session);
    return {
      handled: true,
      reply: formatOptionReviewReply(pickedOption, isAr),
    };
  }

  // Step 2: Explicit confirmation for the staged option
  if (pendingOfferId && DISRUPTION_CONFIRM_PATTERN.test(trimmed)) {
    const result = await confirmDisruptionRebooking({
      disruptionEventId,
      offerId: pendingOfferId,
      cancelOldOrder: true,
    });

    if (result.code === "CONFIRMATION_REQUIRED") {
      const updated = result.updatedOptions?.[0];
      if (updated) {
        session.activeCheckoutSessionId = `disr:${disruptionEventId}:${updated.offerId}`;
        await upsertSession(session);
      }
      const changeAr = updated
        ? `تنبيه مهم: تغير العرض إلى ${updated.fareTotal} ${updated.currency} (${updated.airline} ${updated.flightNumber}). لم يتم حجز أي شيء بعد.\nرد بكلمة *تأكيد* مرة ثانية إذا توافق على السعر والشروط الجديدة، أو *إلغاء*.`
        : "تغير السعر أو شروط التذكرة، ولم يتم حجز أي شيء. رد بكلمة *تأكيد* للمتابعة أو *إلغاء*.";
      return {
        handled: true,
        rebookResult: result,
        reply: isAr
          ? changeAr
          : `${result.message}\nReply *CONFIRM* to accept, or *CANCEL* to abort.`,
      };
    }

    if (result.code === "PASSENGER_DETAILS_REQUIRED") {
      return {
        handled: true,
        rebookResult: result,
        reply: isAr
          ? `ما قدرنا نكمل الحجز لأن فيه بيانات مسافر ناقصة: ${(result.missingPassengerFields ?? []).join("، ")}. ما تم حجز أي شيء.`
          : result.message,
      };
    }

    session.activeAgent = "search_agent";
    session.activeCheckoutSessionId = null;
    await upsertSession(session);

    if (result.success) {
      const cancelAr =
        result.oldTicketCancellation?.status === "cancelled"
          ? `\nتم إلغاء التذكرة القديمة بنجاح (الاسترداد: ${result.oldTicketCancellation.refundAmount ?? "0"} ${result.oldTicketCancellation.refundCurrency ?? result.currency}).`
          : result.oldTicketCancellation?.status === "failed"
            ? `\nتنبيه: حجزك الجديد مؤكد، لكن تعذر إلغاء التذكرة القديمة تلقائياً (${result.oldTicketCancellation.error}). يرجى مراجعة شركة الطيران لإلغائها.`
            : "";
      const replyAr =
        `✅ أبشر! تم تأكيد حجزك البديل بنجاح:\n` +
        `• رقم الحجز الجديد (PNR): *${result.newPnr}*\n` +
        `• الرحلة: ${result.airline} (${result.flightNumber})\n` +
        `• عدد المسافرين: ${result.passengerCount}\n` +
        `• الإجمالي المدفوع: ${result.totalPaid} ${result.currency}` +
        cancelAr;

      return {
        handled: true,
        rebookResult: result,
        reply: isAr ? replyAr : `✅ ${result.message}`,
      };
    }

    return {
      handled: true,
      rebookResult: result,
      reply: isAr
        ? `عذراً، ما اكتمل الحجز: ${result.message}`
        : `Could not complete rebooking: ${result.message}`,
    };
  }

  return {
    handled: true,
    reply: isAr
      ? pendingOfferId
        ? "لإتمام الحجز البديل رد بكلمة *تأكيد* (أو *إلغاء* للتراجع، أو اختر 1 / 2 لتبديل الخيار)."
        : "اختر *1* أو *2* لعرض تفاصيل البديل قبل التأكيد، أو اكتب *إلغاء*."
      : pendingOfferId
        ? "Reply *CONFIRM* to book the selected replacement, *1* or *2* to switch option, or *CANCEL* to abort."
        : "Please reply *1* or *2* to review a replacement option first, or *CANCEL* to dismiss.",
  };
}
