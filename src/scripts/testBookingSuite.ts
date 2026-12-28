// src/scripts/testBookingSuite.ts
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { CreateOrder } from "@duffel/api/types";
import { createBookingAgent, BOOKING_AGENT_TOOL_NAMES } from "../agents/bookingAgent.js";
import { createSearchAgent } from "../agents/searchAgent.js";
import {
  extractMetaInboundMessages,
  toMetaWaId,
  validateMetaWebhookSignature,
} from "../config/metaWhatsapp.js";
import {
  buildTwimlReply,
  normalizeWhatsAppNumber,
  toE164PhoneNumber,
} from "../config/twilio.js";
import {
  type CheckoutRouteDeps,
  type DuffelLiveOfferForOrder,
} from "../routes/checkoutRoutes.js";
import { formatBookingConfirmation, formatTripExtras } from "../services/chatMessages.js";
import type { WhatsAppWebhookDeps } from "../routes/whatsappWebhook.js";
import { createApp } from "../server.js";
import {
  decideTargetAgent,
  handleIncomingUserMessage,
  type OrchestratorDeps,
} from "../services/conversationOrchestrator.js";
import {
  executeConfirmOrderCancellation,
  executeCreateCheckoutLink,
  executeGetMyBookings,
  executeGetOfferDetails,
  executeRequestOrderCancellation,
  getMissingPassengerFields,
  type BookingAgentContext,
  type BookingToolDeps,
  type DuffelOfferLike,
} from "../tools/bookingTools.js";
import type { BaggageOffer } from "../services/trueCostRanker.js";
import type {
  AgentSessionState,
  BookedOrder,
  CheckoutSession,
  RankedFlight,
  SavedProfile,
} from "../types.js";
import { GeminiLimitError } from "../services/geminiFallback.js";
import { createMemoryInboxStore, createMessageInbox } from "../services/messageInbox.js";

const NOW_MS = Date.parse("2026-12-25T12:00:00Z");

const MOCK_PROFILE_AHMED: SavedProfile = {
  id: "prof_ahmed",
  phoneNumber: "whatsapp:+971501234567",
  title: "mr",
  givenName: "Ahmed",
  familyName: "Al Mansoori",
  dateOfBirth: "1995-04-12",
  gender: "m",
  email: "ahmed.sandbox@example.com",
  passportNumber: "A12345678",
  passportExpiry: "2030-08-20",
  nationality: "AE",
  defaultCheckedBags: 1,
  preferredLanguage: "ar",
};

const MOCK_FLIGHT_1: RankedFlight = {
  rank: 1,
  offerId: "off_live_001",
  offerExpiresAt: "2026-12-25T12:30:00Z",
  airlineName: "Emirates",
  airlineIata: "EK",
  flightNumber: "EK001",
  originIata: "DXB",
  destinationIata: "LHR",
  departureTime: "2026-12-26T07:45:00",
  arrivalTime: "2026-12-26T11:40:00",
  durationMinutes: 475,
  stops: 0,
  checkedBagsIncluded: 0,
  fareRules: {
    refundable: false,
    changeable: true,
    changePenaltySummary: "Changeable (75.00 USD fee)",
  },
  trueCost: {
    currency: "USD",
    baseFare: 420,
    mandatoryBagFee: 35,
    layoverPenaltyScore: 0,
    conciergeFee: 5,
    totalTrueCost: 460,
  },
  rankScore: 460,
};

const MOCK_FLIGHT_EXPIRED: RankedFlight = {
  ...MOCK_FLIGHT_1,
  rank: 2,
  offerId: "off_expired_002",
  offerExpiresAt: "2026-12-25T11:45:00Z",
};

const BAG_SLICES = [
  { segments: [{ id: "seg_1", passengers: [{ baggages: [] }] }] },
] as unknown as BaggageOffer["slices"];

function makeBagService(
  id: string,
  segmentIds: string[]
): NonNullable<BaggageOffer["available_services"]>[number] {
  return {
    id,
    type: "baggage",
    maximum_quantity: 2,
    segment_ids: segmentIds,
    total_amount: "35.00",
    total_currency: "USD",
    metadata: { type: "checked" },
  } as NonNullable<BaggageOffer["available_services"]>[number];
}

function makeSession(overrides: Partial<AgentSessionState> = {}): AgentSessionState {
  return {
    phoneNumber: MOCK_PROFILE_AHMED.phoneNumber,
    language: "en",
    activeAgent: "search_agent",
    savedProfile: MOCK_PROFILE_AHMED,
    lastSearchCriteria: {
      originIata: "DXB",
      destinationIata: "LHR",
      departureDate: "2026-12-26",
      cabinClass: "economy",
      checkedBags: 1,
    },
    lastRankedFlights: [structuredClone(MOCK_FLIGHT_1), structuredClone(MOCK_FLIGHT_EXPIRED)],
    activeCheckoutSessionId: null,
    latestOrderId: null,
    updatedAt: new Date(NOW_MS).toISOString(),
    ...overrides,
  };
}

function testSafetyWallToolIsolation() {
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "test_dummy_key_for_construction";

  const searchAgent = createSearchAgent("2026-12-25");
  const bookingAgent = createBookingAgent("2026-12-25");

  const forbidden = [
    "create_order",
    "confirm_booking",
    "charge_payment",
    "book_flight",
    "issue_ticket",
  ];

  const searchToolNames: string[] = searchAgent.tools.map((t) => t.name);
  const bookingToolNames: string[] = bookingAgent.tools.map((t) => t.name);

  assert.deepEqual(bookingToolNames, [...BOOKING_AGENT_TOOL_NAMES] as string[]);
  for (const bad of forbidden) {
    assert.ok(
      !searchToolNames.includes(bad),
      `SearchAgent must NEVER expose forbidden tool: ${bad}`
    );
    assert.ok(
      !bookingToolNames.includes(bad),
      `BookingAgent must NEVER expose forbidden tool: ${bad}`
    );
  }
  console.log("  [PASS] Hard Safety Wall: Agent 1 & Agent 2 have ZERO booking/payment tools.");
}

function testTwilioHelpers() {
  assert.equal(normalizeWhatsAppNumber("+971501234567"), "whatsapp:+971501234567");
  assert.equal(normalizeWhatsAppNumber("whatsapp:+971501234567"), "whatsapp:+971501234567");
  assert.equal(toE164PhoneNumber("whatsapp:+971501234567"), "+971501234567");
  const xml = buildTwimlReply("Hello & Welcome <Traveler>");
  assert.ok(xml.includes("<Response>"));
  assert.ok(xml.includes("<Message>Hello &amp; Welcome &lt;Traveler&gt;</Message>"));
  const emptyXml = buildTwimlReply();
  assert.ok(emptyXml.includes("<Response/>") || emptyXml.includes("<Response></Response>"));
  console.log("  [PASS] Twilio formatting & TwiML XML escaping helpers.");
}

function testMetaWhatsAppHelpers() {
  assert.equal(toMetaWaId("whatsapp:+201012345678"), "201012345678");
  assert.equal(toMetaWaId("+971 50 123 4567"), "971501234567");

  const payload = {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              contacts: [{ wa_id: "201012345678", profile: { name: "Sara" } }],
              messages: [
                {
                  id: "wamid.HBgLMjAx",
                  from: "201012345678",
                  type: "text",
                  text: { body: "عايز رحلة لدبي بكرة" },
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const extracted = extractMetaInboundMessages(payload);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].from, "whatsapp:+201012345678");
  assert.equal(extracted[0].textBody, "عايز رحلة لدبي بكرة");

  const rawBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const secret = "test_meta_app_secret";
  const validSig =
    "sha256=" + crypto.createHmac("sha256", secret).update(rawBuf).digest("hex");
  assert.equal(validateMetaWebhookSignature(rawBuf, validSig, secret), true);
  assert.equal(validateMetaWebhookSignature(rawBuf, "sha256=deadbeef", secret), false);

  console.log("  [PASS] Meta WhatsApp Cloud API payload parsing & HMAC-SHA256 verification.");
}

async function testBookingTools() {
  const savedCheckouts: CheckoutSession[] = [];
  const upsertedSessions: AgentSessionState[] = [];

  const liveOffer: DuffelOfferLike = {
    id: "off_live_001",
    expires_at: "2026-12-25T12:25:00Z",
    total_amount: "420.00",
    total_currency: "USD",
    passenger_identity_documents_required: true,
    conditions: {
      refund_before_departure: { allowed: false },
      change_before_departure: {
        allowed: true,
        penalty_amount: "75.00",
        penalty_currency: "USD",
      },
    },
    slices: BAG_SLICES,
    available_services: [makeBagService("ase_bag_001", ["seg_1"])],
  };

  const deps: BookingToolDeps = {
    resolveFlight: async (flight) =>
      flight.offerId === "off_live_001"
        ? { status: "confirmed", flight, refreshed: false }
        : { status: "unavailable", alternatives: [] },
    saveProfile: async (p) => p,
    expirePendingCheckoutSessions: async () => {},
    getDuffelOfferById: async (id) => {
      if (id === "off_live_001") return liveOffer;
      throw Object.assign(new Error("Offer expired"), { status: 410 });
    },
    getSavedProfileByPhone: async () => MOCK_PROFILE_AHMED,
    createCheckoutSession: async (c) => {
      savedCheckouts.push(c);
      return c;
    },
    upsertSession: async (s) => {
      upsertedSessions.push(structuredClone(s));
      return s;
    },
    nowMs: () => NOW_MS,
    getBaseUrl: () => "https://demo.render.example",
  };

  // 1. Valid offer details + checkout link creation
  const session = makeSession();
  const details = await executeGetOfferDetails(
    { offerId: null, optionRank: 1 },
    session,
    deps
  );
  assert.equal(details.valid, true);
  assert.equal(details.expired, false);
  assert.equal(details.readyForCheckout, true);
  assert.equal(details.offerId, "off_live_001");
  assert.equal(details.fareRules?.changeable, true);

  const linkRes = await executeCreateCheckoutLink(
    { offerId: "off_live_001" },
    session,
    deps
  );
  assert.equal(linkRes.created, true);
  assert.ok(linkRes.checkoutUrl?.startsWith("https://demo.render.example/checkout/"));
  assert.equal(savedCheckouts.length, 1);
  // Expiry must be capped to 15 mins (12:15) since live offer expires at 12:25
  assert.equal(linkRes.expiresAt, "2026-12-25T12:15:00.000Z");
  assert.equal(session.activeAgent, "booking_agent");
  assert.equal(session.activeCheckoutSessionId, savedCheckouts[0].sessionId);

  // 2. Expired offer blocked in both get_offer_details and create_checkout_link
  const expiredDetails = await executeGetOfferDetails(
    { offerId: "off_expired_002", optionRank: null },
    session,
    deps
  );
  assert.equal(expiredDetails.valid, false);
  assert.equal(expiredDetails.expired, true);

  const expiredLink = await executeCreateCheckoutLink(
    { offerId: "off_expired_002" },
    makeSession(),
    deps
  );
  assert.equal(expiredLink.created, false);
  assert.equal(expiredLink.expired, true);
  assert.equal(savedCheckouts.length, 1, "Expired offer must NOT create checkout session");

  // 3. Missing traveler profile / missing passport blocked cleanly
  assert.equal(savedCheckouts[0].flightSummary.requestedCheckedBags, 1);
  const noProfileSession = makeSession({ savedProfile: null });
  const noProfileDeps: BookingToolDeps = {
    ...deps,
    getSavedProfileByPhone: async () => null,
  };
  const missingDetails = await executeGetOfferDetails(
    { offerId: "off_live_001", optionRank: null },
    noProfileSession,
    noProfileDeps
  );
  assert.equal(missingDetails.valid, true);
  assert.equal(missingDetails.readyForCheckout, false);
  assert.ok((missingDetails.missingPassengerFields?.length ?? 0) > 0);

  const blockedLink = await executeCreateCheckoutLink(
    { offerId: "off_live_001" },
    noProfileSession,
    noProfileDeps
  );
  assert.equal(blockedLink.created, false);
  assert.equal(savedCheckouts.length, 1, "Missing profile must NOT create checkout session");

  // Passport field check
  const missingPassportFields = getMissingPassengerFields(
    { ...MOCK_PROFILE_AHMED, passportNumber: null },
    true
  );
  assert.ok(missingPassportFields.includes("passportNumber"));

  console.log("  [PASS] Booking tools (valid offer, expired block, missing profile block, TTL cap).");
}

async function testMultiTurnSessionOrchestrator() {
  const store = new Map<string, AgentSessionState>();
  const historyStore = new Map<string, Array<{ role: "user" | "assistant"; content: string }>>();
  const callLog: Array<{ agent: string; historyLen: number; msg: string }> = [];

  const phone = MOCK_PROFILE_AHMED.phoneNumber;
  store.set(phone, makeSession({ lastRankedFlights: [] }));

  const deps: OrchestratorDeps = {
    getOrCreateSession: async (p) => store.get(p) ?? makeSession({ phoneNumber: p, lastRankedFlights: [] }),
    upsertSession: async (s) => {
      store.set(s.phoneNumber, structuredClone(s));
      return s;
    },
    loadHistory: async (p) =>
      (historyStore.get(p) ?? []).map((t) =>
        t.role === "user"
          ? { role: "user" as const, content: t.content }
          : {
              role: "assistant" as const,
              status: "completed" as const,
              content: [{ type: "output_text" as const, text: t.content }],
            }
      ),
    appendTurn: async (p, role, _agent, content) => {
      const existing = historyStore.get(p) ?? [];
      existing.push({ role, content });
      historyStore.set(p, existing);
    },
    clearHistory: async (p) => {
      historyStore.delete(p);
    },
    runSearchAgent: async (p, msg, history) => {
      callLog.push({ agent: "search_agent", historyLen: history.length, msg });
      const s = store.get(p)!;
      s.lastRankedFlights = [structuredClone(MOCK_FLIGHT_1)];
      s.activeAgent = "search_agent";
      store.set(p, structuredClone(s));
      return {
        reply: "Found Option 1: Emirates EK001 ($460 USD). Reply Option 1 to review.",
        session: s,
        history,
        modelUsed: "mock-gemini",
        latencyMs: 120,
        selectedFlight: null,
        searchLatenciesMs: [120],
      };
    },
    runBookingAgent: async (s, msg, history) => {
      callLog.push({ agent: "booking_agent", historyLen: history.length, msg });
      s.activeAgent = "booking_agent";
      store.set(s.phoneNumber, structuredClone(s));
      return {
        reply: "Here is your Confirm & Pay link: https://demo.render.example/checkout/tok123",
        session: s,
        history,
        modelUsed: "mock-gemini",
        latencyMs: 140,
        returnToSearch: false,
        toolCalls: ["get_offer_details", "create_checkout_link"],
      };
    },
  };

  // Turn 1: Search -> Agent 1
  const t1 = await handleIncomingUserMessage(phone, "ابي رحلة من دبي للندن بكرة مع شنطة", deps);
  assert.equal(t1.routedAgent, "search_agent");
  assert.equal(callLog[0].historyLen, 0);

  // Turn 2: Handoff to Agent 2 -> receives Turn 1 history (2 items)
  const t2 = await handleIncomingUserMessage(phone, "أبغى الخيار 1", deps);
  assert.equal(t2.routedAgent, "booking_agent");
  assert.equal(callLog[1].historyLen, 2, "Agent 2 handoff must receive full prior context");

  // Turn 3: Follow-up question stays on Agent 2 with 4 items of history
  const t3 = await handleIncomingUserMessage(phone, "Is it refundable?", deps);
  assert.equal(t3.routedAgent, "booking_agent");
  assert.equal(callLog[2].historyLen, 4);

  // Turn 4: Explicit new search hands back to Agent 1
  const t4 = await handleIncomingUserMessage(phone, "Actually search again for flights from Dubai to Paris", deps);
  assert.equal(t4.routedAgent, "search_agent");

  // Turn 5: Reset command clears history and ranked flights
  const t5 = await handleIncomingUserMessage(phone, "reset", deps);
  assert.equal(t5.routedAgent, "search_agent");
  assert.equal(store.get(phone)?.lastRankedFlights.length, 0);
  assert.equal((historyStore.get(phone) ?? []).length, 2, "Only the reset and the introduction remain");
  assert.match(t1.reply, /Najm/, "The first reply introduces Najm");
  assert.doesNotMatch(t4.reply, /Najm|نجم/, "Later replies do not");
  assert.match(t5.reply, /Najm|نجم/);

  // Extra router checks
  const withFlights = makeSession({ activeAgent: "search_agent" });
  assert.equal(decideTargetAgent(withFlights, "1"), "booking_agent");
  assert.equal(decideTargetAgent(withFlights, "Option 2"), "booking_agent");
  assert.equal(decideTargetAgent(withFlights, "EK001"), "booking_agent");
  assert.equal(decideTargetAgent(withFlights, "ابحث من جديد لدبي"), "search_agent");
  const known = makeSession({ savedProfile: MOCK_PROFILE_AHMED, lastRankedFlights: [] });
  assert.equal(decideTargetAgent(known, "my email is wrong"), "booking_agent");
  assert.equal(decideTargetAgent(known, "Dubai to London tomorrow"), "search_agent");

  console.log("  [PASS] Multi-turn session persistence & Agent 1 <-> Agent 2 handoff orchestrator.");
}

async function testExpressHttpEndToEnd() {
  const checkoutStore = new Map<string, CheckoutSession>();
  const orderStore = new Map<string, BookedOrder>();
  const sessionState = makeSession({ language: "ar" });
  const sentWhatsApps: Array<{ to: string; body: string }> = [];
  const createdDuffelPayloads: CreateOrder[] = [];

  const activeToken = "tok_valid_12345";
  const expiredToken = "tok_expired_99999";

  checkoutStore.set(activeToken, {
    sessionId: "chk_001",
    token: activeToken,
    phoneNumber: MOCK_PROFILE_AHMED.phoneNumber,
    passengerId: MOCK_PROFILE_AHMED.id,
    offerId: "off_live_001",
    flightSummary: { ...structuredClone(MOCK_FLIGHT_1), requestedCheckedBags: 1 },
    status: "pending",
    checkoutUrl: `http://localhost/checkout/${activeToken}`,
    createdAt: "2026-12-25T11:55:00Z",
    expiresAt: "2026-12-25T12:10:00Z",
  });

  checkoutStore.set(expiredToken, {
    sessionId: "chk_expired",
    token: expiredToken,
    phoneNumber: MOCK_PROFILE_AHMED.phoneNumber,
    passengerId: MOCK_PROFILE_AHMED.id,
    offerId: "off_expired_002",
    flightSummary: structuredClone(MOCK_FLIGHT_EXPIRED),
    status: "pending",
    checkoutUrl: `http://localhost/checkout/${expiredToken}`,
    createdAt: "2026-12-25T11:00:00Z",
    expiresAt: "2026-12-25T11:15:00Z",
  });

  const liveOfferForOrder: DuffelLiveOfferForOrder = {
    id: "off_live_001",
    expires_at: "2026-12-25T12:25:00Z",
    total_amount: "420.00",
    total_currency: "USD",
    passenger_identity_documents_required: true,
    passengers: [{ id: "pas_duffel_001" }],
    slices: BAG_SLICES,
    available_services: [makeBagService("ase_checked_bag_01", ["seg_1"])],
  };

  let rejectSignature = false;
  let geminiLimit: GeminiLimitError | null = null;
  const asyncOutboundMessages: Array<{ to: string; body: string }> = [];
  const metaOutboundMessages: Array<{ to: string; body: string }> = [];
  const typingShownFor: string[] = [];

  const whatsappDeps: WhatsAppWebhookDeps = {
    handleMessage: async (_from, msg) => {
      if (geminiLimit) throw geminiLimit;
      return {
        reply: `Mock agent reply to: ${msg}`,
        routedAgent: "booking_agent",
        session: sessionState,
        latencyMs: 25,
      };
    },
    sendOutbound: async (to, body) => {
      asyncOutboundMessages.push({ to, body });
      return { sent: true, to, messageSid: "SM_mock_001" };
    },
    sendMetaOutbound: async (to, body) => {
      metaOutboundMessages.push({ to, body });
      return { sent: true, to, messageSid: `wamid_out_${metaOutboundMessages.length}` };
    },
    validateRequest: () => !rejectSignature,
    validateMetaSignature: () => !rejectSignature,
    isTwilioConfigured: () => true,
    isMetaConfigured: () => true,
    inbox: createMessageInbox(createMemoryInboxStore(), 0, 5),
    showTyping: async (messageId) => {
      typingShownFor.push(messageId);
    },
  };

  const checkoutDeps: CheckoutRouteDeps = {
    getCheckoutSessionByToken: async (tok) => checkoutStore.get(tok) ?? null,
    updateCheckoutSessionStatus: async (sessionId, status) => {
      for (const item of checkoutStore.values()) {
        if (item.sessionId === sessionId) item.status = status;
      }
    },
    switchCheckoutSessionStatus: async (sessionId, from, to) => {
      const item = [...checkoutStore.values()].find((c) => c.sessionId === sessionId);
      if (item?.status !== from) return false;
      item.status = to;
      return true;
    },
    findDuffelOrder: async () => null,
    getSavedProfileByPhone: async () => MOCK_PROFILE_AHMED,
    getOrCreateSession: async () => sessionState,
    upsertSession: async (s) => {
      Object.assign(sessionState, s);
      return sessionState;
    },
    saveBookedOrder: async (order) => {
      orderStore.set(order.id, order);
      return order;
    },
    getBookedOrdersByPhone: async () => [...orderStore.values()],
    getDuffelOfferById: async (offerId) => {
      if (offerId === "off_live_001") return liveOfferForOrder;
      throw Object.assign(new Error("Offer expired"), { status: 410 });
    },
    createDuffelOrder: async (payload) => {
      createdDuffelPayloads.push(payload);
      return {
        id: "ord_duffel_sandbox_777",
        booking_reference: "ABC123",
        total_amount: payload.payments?.[0]?.amount ?? "455.00",
        total_currency: "USD",
      };
    },
    sendWhatsApp: async (to, body) => {
      sentWhatsApps.push({ to, body });
      return { sent: true, to, messageSid: `SM_${sentWhatsApps.length}` };
    },
    nowMs: () => NOW_MS,
  };

  const app = createApp({ whatsappDeps, checkoutDeps });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // 1. Health endpoint
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { status: string };
    assert.equal(healthJson.status, "healthy");

    // Gemini's limits: the traveler is told to wait, in their own language
    for (const [daily, body, expected] of [
      [false, "Hello", /I am busy right now\. Wait a minute/],
      [false, "مرحبا", /أنا مشغول الآن/],
      [true, "Hello", /as many messages as I can today/],
    ] as const) {
      geminiLimit = new GeminiLimitError(daily, null);
      const res = await fetch(`${base}/webhook/whatsapp?mode=sync`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ From: "whatsapp:+971500000001", Body: body, MessageSid: `SM_limit_${daily}_${body.length}` }),
      });
      assert.match(await res.text(), expected);
    }
    geminiLimit = null;

    // 2. WhatsApp webhook (sync TwiML)
    const waSync = await fetch(`${base}/webhook/whatsapp?mode=sync`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: "whatsapp:+971501234567",
        Body: "Option 1",
        MessageSid: "SM_test_sync",
      }),
    });
    assert.equal(waSync.status, 200);
    const waXml = await waSync.text();
    assert.ok(waXml.includes("Mock agent reply to: Option 1"));

    // 3. WhatsApp webhook (voice note rejected cleanly per Round 1 text-only scope)
    const waVoice = await fetch(`${base}/webhook/whatsapp?mode=sync`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: "whatsapp:+971501234567",
        Body: "",
        NumMedia: "1",
      }),
    });
    assert.equal(waVoice.status, 200);
    const voiceXml = await waVoice.text();
    assert.ok(voiceXml.includes("text messages only"));

    // 4. WhatsApp webhook (async fast-ack < 1.5s + outbound delivery)
    const ackStart = Date.now();
    const waAsync = await fetch(`${base}/webhook/whatsapp?mode=async`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: "whatsapp:+971501234567",
        Body: "أبغى الخيار 1",
        MessageSid: "SM_test_async",
      }),
    });
    const ackMs = Date.now() - ackStart;
    assert.equal(waAsync.status, 200);
    assert.ok(ackMs < 1500, `Async ack must be <1.5s, got ${ackMs}ms`);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(asyncOutboundMessages.length, 1);
    assert.ok(asyncOutboundMessages[0].body.includes("أبغى الخيار 1"));

    // 5. WhatsApp webhook rejects invalid signature
    rejectSignature = true;
    const waBadSig = await fetch(`${base}/webhook/whatsapp`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "whatsapp:+971501234567", Body: "hi" }),
    });
    assert.equal(waBadSig.status, 403);
    rejectSignature = false;

    // 5b. Meta Cloud API GET webhook challenge (valid + invalid verify token)
    const prevVerify = process.env.META_WHATSAPP_VERIFY_TOKEN;
    process.env.META_WHATSAPP_VERIFY_TOKEN = "test_verify_tok_99";
    const metaVerifyOk = await fetch(
      `${base}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=test_verify_tok_99&hub.challenge=challenge_12345`
    );
    assert.equal(metaVerifyOk.status, 200);
    assert.equal(await metaVerifyOk.text(), "challenge_12345");

    const metaVerifyBad = await fetch(
      `${base}/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=challenge_12345`
    );
    assert.equal(metaVerifyBad.status, 403);
    if (prevVerify === undefined) {
      delete process.env.META_WHATSAPP_VERIFY_TOKEN;
    } else {
      process.env.META_WHATSAPP_VERIFY_TOKEN = prevVerify;
    }

    // 5c. Meta Cloud API POST inbound text + duplicate wamid deduplication + voice note + status-only
    const metaTextPayload = {
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                messages: [
                  {
                    id: "wamid.unique_001",
                    from: "201012345678",
                    type: "text",
                    text: { body: "Option 1" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const metaPost1 = await fetch(`${base}/webhook/whatsapp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(metaTextPayload),
    });
    assert.equal(metaPost1.status, 200);
    // Duplicate webhook retry with identical wamid must be skipped
    const metaPostDup = await fetch(`${base}/webhook/whatsapp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(metaTextPayload),
    });
    assert.equal(metaPostDup.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(metaOutboundMessages.length, 1, "Duplicate Meta wamid should not reply twice");
    assert.deepEqual(typingShownFor, ["wamid.unique_001"]);
    assert.equal(metaOutboundMessages[0].to, "whatsapp:+201012345678");
    assert.ok(metaOutboundMessages[0].body.includes("Mock agent reply to: Option 1"));

    // Meta voice note -> text-only polite notice
    const metaVoiceRes = await fetch(`${base}/webhook/whatsapp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            changes: [
              {
                field: "messages",
                value: {
                  messages: [{ id: "wamid.audio_002", from: "201012345678", type: "audio" }],
                },
              },
            ],
          },
        ],
      }),
    });
    assert.equal(metaVoiceRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(metaOutboundMessages.length, 2);
    assert.ok(metaOutboundMessages[1].body.includes("text messages only"));

    // Meta status-only webhook (delivered/read) -> 200 OK with zero outbound messages
    const metaStatusRes = await fetch(`${base}/webhook/whatsapp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        object: "whatsapp_business_account",
        entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: "wamid.1", status: "read" }] } }] }],
      }),
    });
    assert.equal(metaStatusRes.status, 200);
    assert.equal(metaOutboundMessages.length, 2);

    // 5d. Vercel serverless await-before-ack mode: reply is delivered BEFORE HTTP 200 returns
    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = "1";
    try {
      const serverlessRes = await fetch(`${base}/webhook/whatsapp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          object: "whatsapp_business_account",
          entry: [
            {
              changes: [
                {
                  field: "messages",
                  value: {
                    messages: [
                      {
                        id: "wamid.vercel_sync_003",
                        from: "201012345678",
                        type: "text",
                        text: { body: "Option 2" },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        }),
      });
      assert.equal(serverlessRes.status, 200);
      assert.equal(
        metaOutboundMessages.length,
        3,
        "In Vercel serverless mode, Meta outbound must complete BEFORE returning HTTP 200"
      );
      assert.ok(metaOutboundMessages[2].body.includes("Option 2"));
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }

    // 6. Checkout HTML page served cleanly
    const htmlRes = await fetch(`${base}/checkout/${activeToken}`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes("Confirm &amp; Pay"));

    // 7. GET /api/checkout/:token returns masked passport + flight details
    const checkoutApiRes = await fetch(`${base}/api/checkout/${activeToken}`);
    assert.equal(checkoutApiRes.status, 200);
    const checkoutJson = (await checkoutApiRes.json()) as {
      status: string;
      passenger: { maskedPassport: string };
      flightSummary: RankedFlight;
    };
    assert.equal(checkoutJson.status, "pending");
    assert.equal(checkoutJson.passenger.maskedPassport, "•••••5678");
    assert.equal(checkoutJson.flightSummary.trueCost.totalTrueCost, 460);

    // 8. GET /api/checkout/:expiredToken -> 410 Gone
    const expiredApiRes = await fetch(`${base}/api/checkout/${expiredToken}`);
    assert.equal(expiredApiRes.status, 410);
    assert.equal(checkoutStore.get(expiredToken)?.status, "expired");

    // 9. POST /api/confirm-booking without explicit fare-rules consent -> 400
    const noConsentRes = await fetch(`${base}/api/confirm-booking`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: activeToken, acceptFareRules: false }),
    });
    assert.equal(noConsentRes.status, 400);
    assert.equal(createdDuffelPayloads.length, 0);

    // 10. POST /api/confirm-booking on expired token -> 410, NEVER calls Duffel
    const confirmExpiredRes = await fetch(`${base}/api/confirm-booking`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: expiredToken, acceptFareRules: true }),
    });
    assert.equal(confirmExpiredRes.status, 410);
    assert.equal(createdDuffelPayloads.length, 0);

    // 11. POST /api/confirm-booking on valid token -> issues Duffel Sandbox order, saves PNR, sends 2 WhatsApp messages
    const confirmRes = await fetch(`${base}/api/confirm-booking`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: activeToken, acceptFareRules: true }),
    });
    assert.equal(confirmRes.status, 200);
    const confirmJson = (await confirmRes.json()) as {
      ok: boolean;
      order: BookedOrder;
      whatsappDelivered: boolean;
      upsellDelivered: boolean;
    };
    assert.equal(confirmJson.ok, true);
    assert.equal(confirmJson.order.bookingReferencePNR, "ABC123");
    assert.equal(confirmJson.order.duffelOrderId, "ord_duffel_sandbox_777");
    assert.equal(confirmJson.whatsappDelivered, true);
    assert.equal(confirmJson.upsellDelivered, true);

    // Verify Duffel order payload includes instant type, passenger passport doc, checked bag service, and exact balance payment (420 + 35 = 455.00)
    assert.equal(createdDuffelPayloads.length, 1);
    const payload = createdDuffelPayloads[0];
    assert.equal(payload.type, "instant");
    assert.equal(payload.passengers[0].id, "pas_duffel_001");
    assert.equal(payload.passengers[0].phone_number, "+971501234567");
    assert.equal(payload.passengers[0].identity_documents?.[0].unique_identifier, "A12345678");
    assert.equal(payload.services?.[0].id, "ase_checked_bag_01");
    assert.equal(payload.payments?.[0].amount, "455.00");

    // Verify Supabase order saved + checkout confirmed + 2 Arabic WhatsApp messages (PNR + Phase 2 upsell)
    assert.equal(orderStore.size, 1);
    assert.equal(checkoutStore.get(activeToken)?.status, "confirmed");
    assert.equal(sessionState.latestOrderId, confirmJson.order.id);
    assert.equal(sentWhatsApps.length, 2);
    assert.ok(sentWhatsApps[0].body.includes("ABC123"));
    assert.ok(sentWhatsApps[1].body.includes("Duffel Stays"));
    assert.ok(sentWhatsApps[1].body.includes("Airalo"));

    // 12. Replay protection: confirming same token twice returns 409 and NEVER double-books
    const replayRes = await fetch(`${base}/api/confirm-booking`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: activeToken, acceptFareRules: true }),
    });
    assert.equal(replayRes.status, 409);
    assert.equal(createdDuffelPayloads.length, 1, "Replay must NEVER trigger a second Duffel order");

    // 13. English confirmation & upsell message formatters
    assert.ok(!JSON.stringify(confirmJson).includes("A12345678"), "Passport must stay private");
    const [savedOrder] = [...orderStore.values()];
    const enTicket = formatBookingConfirmation(savedOrder, "en");
    const enUpsell = formatTripExtras("LHR", "en");
    assert.ok(enTicket.includes("ABC123") && enTicket.includes("Emirates"));
    assert.ok(enUpsell.includes("London") && enUpsell.includes("Airalo"));

    console.log("  [PASS] Full Express HTTP integration (health, WhatsApp sync/async/voice/sig, checkout UI, Duffel PNR, upsell, replay guard).");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

async function testPostBookingSelfService() {
  const orders: BookedOrder[] = [
    {
      id: "ord_local_self_01",
      duffelOrderId: "ord_duffel_self_01",
      bookingReferencePNR: "XYZ789",
      phoneNumber: MOCK_PROFILE_AHMED.phoneNumber,
      passenger: MOCK_PROFILE_AHMED,
      flight: structuredClone(MOCK_FLIGHT_1),
      totalPaid: 460,
      currency: "USD",
      status: "confirmed",
      createdAt: "2026-12-25T10:00:00Z",
    },
  ];
  let confirmCalls = 0;

  const deps: BookingToolDeps = {
    expirePendingCheckoutSessions: async () => undefined,
    resolveFlight: async () => ({ status: "unavailable", alternatives: [] }),
    saveProfile: async (p) => p,
    getDuffelOfferById: async () => {
      throw new Error("not needed");
    },
    getSavedProfileByPhone: async () => MOCK_PROFILE_AHMED,
    createCheckoutSession: async (c) => c,
    upsertSession: async (s) => s,
    getBookedOrdersByPhone: async (phone) =>
      orders.filter((o) => o.phoneNumber === phone),
    updateBookedOrderStatus: async (orderId, status) => {
      const found = orders.find((o) => o.id === orderId);
      if (found) found.status = status;
    },
    createDuffelOrderCancellation: async (duffelOrderId) => ({
      id: "ore_cancel_quote_01",
      order_id: duffelOrderId,
      refund_amount: "385.00",
      refund_currency: "USD",
      refund_to: "balance",
      expires_at: "2026-12-25T12:15:00Z",
    }),
    listDuffelOrderCancellations: async (duffelOrderId) => [
      {
        id: "ore_cancel_quote_01",
        order_id: duffelOrderId,
        refund_amount: "385.00",
        refund_currency: "USD",
        refund_to: "balance",
        expires_at: "2026-12-25T12:15:00Z",
        confirmed_at: null,
      },
    ],
    confirmDuffelOrderCancellation: async (cancellationId) => {
      confirmCalls++;
      return {
        id: cancellationId,
        order_id: "ord_duffel_self_01",
        refund_amount: "385.00",
        refund_currency: "USD",
        confirmed_at: "2026-12-25T12:01:00Z",
      };
    },
    nowMs: () => NOW_MS,
    getBaseUrl: () => "https://demo.vercel.app",
  };

  // 1. Router sends post-booking requests to Agent 2 even with empty lastRankedFlights
  const emptySession = makeSession({ lastRankedFlights: [], activeAgent: "search_agent" });
  assert.equal(decideTargetAgent(emptySession, "show my booking"), "booking_agent");
  assert.equal(decideTargetAgent(emptySession, "cancel my ticket"), "booking_agent");
  assert.equal(decideTargetAgent(emptySession, "change my flight date"), "booking_agent");
  assert.equal(decideTargetAgent(emptySession, "اعرض حجزي"), "booking_agent");
  assert.equal(decideTargetAgent(emptySession, "ألغي حجزي"), "booking_agent");

  // 2. get_my_bookings returns traveler's PNR and fare rules
  const ctx: BookingAgentContext = {
    ...makeSession({ lastRankedFlights: [] }),
    userMessages: ["show my booking"],
    cancellationQuotedThisTurn: false,
  };
  const bookingsRes = await executeGetMyBookings(ctx, deps);
  assert.equal(bookingsRes.found, true);
  assert.equal(bookingsRes.bookings[0].bookingReferencePNR, "XYZ789");

  // 3. Step 1 cancellation quote returns refund amount and blocks same-turn confirm
  const quoteRes = await executeRequestOrderCancellation(
    { bookingReferencePNR: null },
    ctx,
    deps
  );
  assert.equal(quoteRes.quoted, true);
  assert.equal(quoteRes.refundAmount, "385.00");
  assert.equal(ctx.cancellationQuotedThisTurn, true);

  const sameTurnBlocked = await executeConfirmOrderCancellation(
    { cancellationId: "ore_cancel_quote_01", bookingReferencePNR: "XYZ789" },
    ctx,
    deps
  );
  assert.equal(sameTurnBlocked.cancelled, false);
  assert.equal(confirmCalls, 0, "Must NEVER confirm cancellation in the same turn as quote");

  // 4. Next turn without explicit yes is also blocked
  ctx.cancellationQuotedThisTurn = false;
  ctx.userMessages = ["wait, how much is the refund?"];
  const unconfirmedBlocked = await executeConfirmOrderCancellation(
    { cancellationId: "ore_cancel_quote_01", bookingReferencePNR: "XYZ789" },
    ctx,
    deps
  );
  assert.equal(unconfirmedBlocked.cancelled, false);
  assert.equal(confirmCalls, 0);

  // 5. Next turn with explicit confirmation resolves live Duffel quote automatically (even with cancellationId=null)
  ctx.userMessages = ["yes, confirm cancel"];
  const confirmed = await executeConfirmOrderCancellation(
    { cancellationId: null, bookingReferencePNR: "XYZ789" },
    ctx,
    deps
  );
  assert.equal(confirmed.cancelled, true);
  assert.equal(confirmed.cancellationId, "ore_cancel_quote_01");
  assert.equal(confirmCalls, 1);
  assert.equal(orders[0].status, "cancelled");

  console.log("  [PASS] Post-booking self-service (show bookings, 2-step cancellation guardrails, routing).");
}

async function main() {
  console.log("=== Booking & Safety Gate Verification Suite ===\n");
  testSafetyWallToolIsolation();
  testTwilioHelpers();
  testMetaWhatsAppHelpers();
  await testBookingTools();
  await testPostBookingSelfService();
  await testMultiTurnSessionOrchestrator();
  await testExpressHttpEndToEnd();
  console.log("\nAll Booking & Safety Gate tests passed (7/7 suites)!");
}

main().catch((err) => {
  console.error("Booking suite failed:", err);
  process.exit(1);
});
