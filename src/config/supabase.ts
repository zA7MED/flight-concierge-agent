// src/config/supabase.ts
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type {
  AgentRole,
  AgentSessionState,
  BookedOrder,
  CheckoutSession,
  RankedFlight,
  SavedProfile,
  SearchCriteria,
  SupportedLanguage,
} from "../types.js";

let supabaseInstance: SupabaseClient | null = null;

/**
 * Returns a singleton Supabase server client using the Service Role key.
 */
export function getSupabaseClient(): SupabaseClient {
  if (supabaseInstance) {
    return supabaseInstance;
  }

  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!url || !key) {
    throw new Error(
      "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment."
    );
  }

  supabaseInstance = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return supabaseInstance;
}

interface ProfileRow {
  id: string;
  phone_number: string;
  title: SavedProfile["title"];
  given_name: string;
  family_name: string;
  date_of_birth: string;
  gender: "m" | "f" | null;
  email: string;
  passport_number: string | null;
  passport_expiry: string | null;
  nationality: string | null;
  default_checked_bags: number;
  preferred_language: SupportedLanguage;
}

interface SessionRow {
  phone_number: string;
  language: SupportedLanguage;
  active_agent: AgentRole;
  saved_profile: SavedProfile | null;
  last_search_criteria: SearchCriteria | null;
  last_ranked_flights: RankedFlight[] | null;
  active_checkout_session_id: string | null;
  latest_order_id: string | null;
  updated_at: string;
}

interface CheckoutSessionRow {
  session_id: string;
  token: string;
  phone_number: string;
  passenger_id: string;
  offer_id: string;
  flight_summary: RankedFlight;
  status: CheckoutSession["status"];
  checkout_url: string;
  created_at: string;
  expires_at: string;
}

interface OrderRow {
  id: string;
  duffel_order_id: string;
  booking_reference_pnr: string;
  phone_number: string;
  passenger: SavedProfile;
  flight: RankedFlight;
  total_paid: number | string;
  currency: string;
  status: BookedOrder["status"];
  created_at: string;
}

/**
 * Infers Duffel passenger gender from honorific title to avoid asking twice.
 */
export function inferGenderFromTitle(
  title: SavedProfile["title"]
): "m" | "f" {
  return title === "mr" ? "m" : "f";
}

function mapProfileRow(row: ProfileRow): SavedProfile {
  return {
    id: row.id,
    phoneNumber: row.phone_number,
    title: row.title,
    givenName: row.given_name,
    familyName: row.family_name,
    dateOfBirth: row.date_of_birth,
    gender: row.gender ?? inferGenderFromTitle(row.title),
    email: row.email,
    passportNumber: row.passport_number,
    passportExpiry: row.passport_expiry,
    nationality: row.nationality,
    defaultCheckedBags: row.default_checked_bags,
    preferredLanguage: row.preferred_language,
  };
}

function mapSessionRow(row: SessionRow): AgentSessionState {
  return {
    phoneNumber: row.phone_number,
    language: row.language,
    activeAgent: row.active_agent,
    savedProfile: row.saved_profile,
    lastSearchCriteria: row.last_search_criteria,
    lastRankedFlights: row.last_ranked_flights ?? [],
    activeCheckoutSessionId: row.active_checkout_session_id,
    latestOrderId: row.latest_order_id,
    updatedAt: row.updated_at,
  };
}

function mapCheckoutRow(row: CheckoutSessionRow): CheckoutSession {
  return {
    sessionId: row.session_id,
    token: row.token,
    phoneNumber: row.phone_number,
    passengerId: row.passenger_id,
    offerId: row.offer_id,
    flightSummary: row.flight_summary,
    status: row.status,
    checkoutUrl: row.checkout_url,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function mapOrderRow(row: OrderRow): BookedOrder {
  return {
    id: row.id,
    duffelOrderId: row.duffel_order_id,
    bookingReferencePNR: row.booking_reference_pnr,
    phoneNumber: row.phone_number,
    passenger: row.passenger,
    flight: row.flight,
    totalPaid: Number(row.total_paid),
    currency: row.currency,
    status: row.status,
    createdAt: row.created_at,
  };
}

/**
 * Looks up a saved traveler profile by WhatsApp phone number (or falls back to ID).
 */
export async function getSavedProfileByPhone(
  phoneNumber: string
): Promise<SavedProfile | null> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("profiles")
    .select("*")
    .eq("phone_number", phoneNumber)
    .maybeSingle<ProfileRow>();

  if (error) {
    throw new Error(`Supabase profile lookup failed: ${error.message}`);
  }
  return data ? mapProfileRow(data) : null;
}

/**
 * Creates or updates the traveler profile for a WhatsApp phone number.
 */
export async function saveProfile(profile: SavedProfile): Promise<SavedProfile> {
  const row: ProfileRow = {
    id: profile.id,
    phone_number: profile.phoneNumber,
    title: profile.title,
    given_name: profile.givenName,
    family_name: profile.familyName,
    date_of_birth: profile.dateOfBirth,
    gender: profile.gender ?? null,
    email: profile.email,
    passport_number: profile.passportNumber ?? null,
    passport_expiry: profile.passportExpiry ?? null,
    nationality: profile.nationality ?? null,
    default_checked_bags: profile.defaultCheckedBags,
    preferred_language: profile.preferredLanguage,
  };
  const { data, error } = await getSupabaseClient()
    .from("profiles")
    .upsert(row, { onConflict: "phone_number" })
    .select("*")
    .single<ProfileRow>();

  if (error) {
    throw new Error(`Supabase profile save failed: ${error.message}`);
  }
  return mapProfileRow(data);
}

/**
 * Fetches or initializes the persistent conversation session for a WhatsApp user.
 */
export async function getOrCreateSession(
  phoneNumber: string
): Promise<AgentSessionState> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("sessions")
    .select("*")
    .eq("phone_number", phoneNumber)
    .maybeSingle<SessionRow>();

  if (error) {
    throw new Error(`Supabase session lookup failed: ${error.message}`);
  }
  if (data) {
    return mapSessionRow(data);
  }

  const savedProfile = await getSavedProfileByPhone(phoneNumber);
  const initialSession: AgentSessionState = {
    phoneNumber,
    language: savedProfile?.preferredLanguage ?? "en",
    activeAgent: "search_agent",
    savedProfile,
    lastSearchCriteria: null,
    lastRankedFlights: [],
    activeCheckoutSessionId: null,
    latestOrderId: null,
    updatedAt: new Date().toISOString(),
  };

  await upsertSession(initialSession);
  return initialSession;
}

/**
 * Persists updated conversation state for a WhatsApp user.
 */
export async function upsertSession(
  session: AgentSessionState
): Promise<AgentSessionState> {
  const supabase = getSupabaseClient();
  const row: SessionRow = {
    phone_number: session.phoneNumber,
    language: session.language,
    active_agent: session.activeAgent,
    saved_profile: session.savedProfile,
    last_search_criteria: session.lastSearchCriteria,
    last_ranked_flights: session.lastRankedFlights,
    active_checkout_session_id: session.activeCheckoutSessionId,
    latest_order_id: session.latestOrderId,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from("sessions")
    .upsert(row, { onConflict: "phone_number" })
    .select("*")
    .single<SessionRow>();

  if (error) {
    throw new Error(`Supabase session upsert failed: ${error.message}`);
  }
  return mapSessionRow(data);
}

/**
 * Saves a pending checkout session generated by Agent 2.
 */
export async function createCheckoutSession(
  checkout: CheckoutSession
): Promise<CheckoutSession> {
  const supabase = getSupabaseClient();
  const row: CheckoutSessionRow = {
    session_id: checkout.sessionId,
    token: checkout.token,
    phone_number: checkout.phoneNumber,
    passenger_id: checkout.passengerId,
    offer_id: checkout.offerId,
    flight_summary: checkout.flightSummary,
    status: checkout.status,
    checkout_url: checkout.checkoutUrl,
    created_at: checkout.createdAt,
    expires_at: checkout.expiresAt,
  };

  const { data, error } = await supabase
    .from("checkout_sessions")
    .insert(row)
    .select("*")
    .single<CheckoutSessionRow>();

  if (error) {
    throw new Error(`Supabase checkout insert failed: ${error.message}`);
  }
  return mapCheckoutRow(data);
}

/**
 * Retrieves a pending checkout session by its public URL token.
 */
export async function getCheckoutSessionByToken(
  token: string
): Promise<CheckoutSession | null> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("checkout_sessions")
    .select("*")
    .eq("token", token)
    .maybeSingle<CheckoutSessionRow>();

  if (error) {
    throw new Error(`Supabase checkout lookup failed: ${error.message}`);
  }
  return data ? mapCheckoutRow(data) : null;
}

/**
 * Lists a traveler's links whose payment was interrupted, newest first.
 */
export async function getFailedCheckoutSessions(
  phoneNumber: string
): Promise<CheckoutSession[]> {
  const { data, error } = await getSupabaseClient()
    .from("checkout_sessions")
    .select("*")
    .eq("phone_number", phoneNumber)
    .eq("status", "failed")
    .order("created_at", { ascending: false })
    .limit(5);

  if (error) {
    throw new Error(`Supabase checkout lookup failed: ${error.message}`);
  }
  return ((data ?? []) as CheckoutSessionRow[]).map(mapCheckoutRow);
}

/**
 * Updates the status of a checkout session (e.g., pending -> confirmed).
 */
export async function updateCheckoutSessionStatus(
  sessionId: string,
  status: CheckoutSession["status"]
): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from("checkout_sessions")
    .update({ status })
    .eq("session_id", sessionId);

  if (error) {
    throw new Error(`Supabase checkout status update failed: ${error.message}`);
  }
}

/**
 * Changes a checkout session's status only if nobody changed it first, so two clicks on
 * "Confirm & Pay" cannot both continue.
 */
export async function switchCheckoutSessionStatus(
  sessionId: string,
  from: CheckoutSession["status"],
  to: CheckoutSession["status"],
  flightSummary?: CheckoutSession["flightSummary"]
): Promise<boolean> {
  const { data, error } = await getSupabaseClient()
    .from("checkout_sessions")
    .update({ status: to, ...(flightSummary ? { flight_summary: flightSummary } : {}) })
    .eq("session_id", sessionId)
    .eq("status", from)
    .select("session_id");

  if (error) {
    throw new Error(`Supabase checkout status update failed: ${error.message}`);
  }
  return data.length === 1;
}

/**
 * Turns off a traveler's unpaid checkout links, so only their newest link can be paid.
 */
export async function expirePendingCheckoutSessions(phoneNumber: string): Promise<void> {
  const { error } = await getSupabaseClient()
    .from("checkout_sessions")
    .update({ status: "expired" })
    .eq("phone_number", phoneNumber)
    .eq("status", "pending");

  if (error) {
    throw new Error(`Supabase checkout expiry failed: ${error.message}`);
  }
}

/**
 * Inserts a confirmed airline order after deterministic Duffel booking succeeds.
 */
export async function saveBookedOrder(order: BookedOrder): Promise<BookedOrder> {
  const supabase = getSupabaseClient();
  const row: OrderRow = {
    id: order.id,
    duffel_order_id: order.duffelOrderId,
    booking_reference_pnr: order.bookingReferencePNR,
    phone_number: order.phoneNumber,
    passenger: order.passenger,
    flight: order.flight,
    total_paid: order.totalPaid,
    currency: order.currency,
    status: order.status,
    created_at: order.createdAt,
  };

  const { data, error } = await supabase
    .from("orders")
    .insert(row)
    .select("*")
    .single<OrderRow>();

  if (error) {
    throw new Error(`Supabase order insert failed: ${error.message}`);
  }
  return mapOrderRow(data);
}

/**
 * Fetches an order by internal order ID (used by Agent 3 during disruption recovery).
 */
export async function getBookedOrderById(
  orderId: string
): Promise<BookedOrder | null> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle<OrderRow>();

  if (error) {
    throw new Error(`Supabase order lookup failed: ${error.message}`);
  }
  return data ? mapOrderRow(data) : null;
}

/**
 * Fetches a traveler's recent booked orders scoped strictly to their WhatsApp phone number.
 */
export async function getBookedOrdersByPhone(
  phoneNumber: string,
  limit: number = 5
): Promise<BookedOrder[]> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("phone_number", phoneNumber)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    throw new Error(`Supabase orders lookup failed: ${error.message}`);
  }
  return ((data ?? []) as OrderRow[]).map(mapOrderRow);
}

/**
 * Updates the status of a booked order (e.g., confirmed -> cancelled).
 */
export async function updateBookedOrderStatus(
  orderId: string,
  status: BookedOrder["status"]
): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from("orders")
    .update({ status })
    .eq("id", orderId);

  if (error) {
    throw new Error(`Supabase order status update failed: ${error.message}`);
  }
}
