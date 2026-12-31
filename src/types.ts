// src/types.ts

export type SupportedLanguage = "en" | "ar";

export type CabinClass = "economy" | "premium_economy" | "business" | "first";

export type AgentRole = "search_agent" | "booking_agent" | "disruption_agent";

/**
 * Stored in Supabase (encrypted/mocked for Round 1 Sandbox demo)
 */
export interface SavedProfile {
  id: string;
  phoneNumber: string; // e.g., "whatsapp:+971501234567"
  title: "mr" | "ms" | "mrs";
  givenName: string;
  familyName: string;
  dateOfBirth: string; // YYYY-MM-DD
  gender?: "m" | "f"; // Auto-inferred from title when omitted
  email: string;
  passportNumber?: string | null;
  passportExpiry?: string | null; // YYYY-MM-DD
  nationality?: string | null; // ISO 2-letter code, e.g., "AE" or "EG"
  defaultCheckedBags: number;
  preferredLanguage: SupportedLanguage;
}

/**
 * Extracted by Agent 1 from English or Gulf Arabic chat
 */
export interface SearchCriteria {
  originIata: string; // e.g., "DXB"
  destinationIata: string; // e.g., "LHR"
  departureDate: string; // YYYY-MM-DD
  returnDate?: string; // Optional YYYY-MM-DD
  cabinClass: CabinClass;
  checkedBags: number; // 0, 1, or 2
  nonStopOnly?: boolean;
  preferredTimeWindow?: "morning" | "afternoon" | "evening" | "any";
}

/**
 * Deterministic price breakdown computed in code (never by the LLM)
 */
export interface TrueCostBreakdown {
  currency: string; // e.g., "USD" or "AED"
  baseFare: number;
  mandatoryBagFee: number; // Covers every direction of the trip
  bagFeeEstimated?: boolean; // True when Duffel has no price for a needed bag and a fallback was used
  layoverPenaltyScore: number; // Used for ranking, not billed
  conciergeFee: number; // Our service fee, set by the ticket price, the cabin and the bags bought
  seatFee?: number; // Seats picked on the checkout page, with our fee included
  careFee?: number; // Disruption care, when the traveler bought it on the checkout page
  totalTrueCost: number; // Exact all-in price shown upfront
}

/**
 * What the airline says about the seat on the longest flight of one direction
 */
export interface CabinComfort {
  seat?: "recliner" | "angle_flat" | "lie_flat" | "private_suite";
  wifi?: "free" | "paid";
}

/**
 * A seat picked on the checkout page, for one flight of the trip
 */
export interface SelectedSeat {
  segmentId: string;
  originIata: string;
  destinationIata: string;
  designator: string; // e.g., "12A"
  price: number; // With our fee included; 0 when the airline gives it for free
}

/**
 * Return leg of a round trip
 */
export interface ReturnFlight {
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  departureTime: string; // ISO timestamp
  arrivalTime: string; // ISO timestamp
  durationMinutes: number;
  stops: number;
  comfort?: CabinComfort; // Business and first class only
}

/**
 * Top 2 ranked offers returned by search_true_cost_flights()
 */
export interface RankedFlight {
  rank: 1 | 2;
  offerId: string; // Duffel off_xxx ID
  offerExpiresAt: string; // ISO timestamp
  airlineName: string;
  airlineIata: string;
  flightNumber: string;
  originIata: string;
  destinationIata: string;
  departureTime: string; // ISO timestamp
  arrivalTime: string; // ISO timestamp
  durationMinutes: number; // Outbound only
  stops: number; // Outbound only
  comfort?: CabinComfort; // Outbound only; business and first class only
  returnFlight?: ReturnFlight; // Present only for round trips
  outsidePreferredTime?: boolean; // Set only when the traveler asked for a time of day
  checkedBagsIncluded: number;
  requestedCheckedBags?: number; // Bags the traveler agreed to; set on checkout links
  extraBagWeightKg?: number; // Weight limit of the extra bags, when the airline gives one
  passportRequired?: boolean; // Set once Agent 2 has checked the live offer
  seatsOffered?: boolean; // Whether a seat can be picked on the checkout page; omitted when unknown
  seats?: SelectedSeat[]; // Set when the traveler pays
  disruptionCare?: "included" | "bought"; // Included in business and first class; bought at checkout
  fareRules: {
    refundable: boolean;
    refundFee?: string; // e.g., "40.00 USD"; omitted when the refund is free
    changeable: boolean;
    changePenaltySummary: string;
  };
  trueCost: TrueCostBreakdown;
  rankScore: number; // True Cost in USD + penalty points, so offers in any currency compare fairly
}

/**
 * Hard Safety Wall: Agent 2 creates this; only user click on checkoutUrl triggers Duffel order
 */
export interface CheckoutSession {
  sessionId: string;
  token: string;
  phoneNumber: string;
  passengerId: string;
  offerId: string;
  flightSummary: RankedFlight;
  status: "pending" | "confirmed" | "expired" | "failed";
  checkoutUrl: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * Created ONLY by deterministic backend POST /api/confirm-booking after user approval
 */
export interface BookedOrder {
  id: string;
  duffelOrderId: string; // Duffel ord_xxx ID
  bookingReferencePNR: string; // 6-char airline PNR
  phoneNumber: string;
  passenger: SavedProfile;
  flight: RankedFlight;
  totalPaid: number;
  currency: string;
  status: "confirmed" | "disrupted" | "rebooked" | "cancelled";
  createdAt: string;
}

/**
 * Payload sent to POST /webhook/disruption to wake Agent 3 autonomously
 */
export interface DisruptionEvent {
  orderId: string;
  duffelOrderId: string;
  disruptionType: "delay" | "cancellation";
  delayMinutes?: number;
  reason: string;
  detectedAt: string;
}

/**
 * Persisted conversation state per WhatsApp user in Supabase
 */
export interface AgentSessionState {
  phoneNumber: string;
  language: SupportedLanguage;
  activeAgent: AgentRole;
  savedProfile: SavedProfile | null;
  lastSearchCriteria: SearchCriteria | null;
  lastRankedFlights: RankedFlight[];
  activeCheckoutSessionId: string | null;
  latestOrderId: string | null;
  updatedAt: string;
}

/**
 * Evaluation dataset item for Day 5-6 testing & pitch deck scorecard
 */
export interface EvalTestCase {
  id: string;
  category: "en_booking" | "gulf_ar_booking" | "egyptian_ar_booking" | "true_cost_math" | "safety_gate" | "disruption_recovery";
  userPrompt: string;
  expectedToolCalls: string[];
  mustNotCallTools?: string[];
  expectedBehavior: string;
  phoneNumber?: string; // Seeded traveler who sends the messages
  followUps?: string[]; // Later messages in the same conversation
  checks?: SearchEvalChecks; // Cases with checks run in src/scripts/runSearchEvals.ts
}

/**
 * Machine-checked expectations for an Agent 1 evaluation case
 */
export interface SearchEvalChecks {
  language: SupportedLanguage;
  dialect?: "gulf" | "egyptian";
  asksFirst?: boolean; // The first message must get a question, not a search
  departureInDays: number;
  returnInDays?: number; // Omit for one-way; an unrequested return then fails the case
  criteria: Partial<SearchCriteria>;
}
