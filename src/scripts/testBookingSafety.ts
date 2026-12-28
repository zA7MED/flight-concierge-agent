// src/scripts/testBookingSafety.ts
// Offline tests for checkout, Agent 2 hand-off, new travelers and webhook signatures.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Request } from "express";
import type { CreateOrder } from "@duffel/api/types";
import { validateTwilioWebhookRequest } from "../config/twilio.js";
import type { CheckoutRouteDeps, DuffelLiveOfferForOrder } from "../routes/checkoutRoutes.js";
import { createApp } from "../server.js";
import {
  handleIncomingUserMessage,
  type OrchestratorDeps,
} from "../services/conversationOrchestrator.js";
import {
  settleFailedCheckout,
  type CheckoutRecoveryDeps,
} from "../services/checkoutRecovery.js";
import type { TravelerDetails } from "../services/travelerDetails.js";
import type { SelectionResult } from "../services/offerRefresh.js";
import {
  executeCreateCheckoutLink,
  executeGetOfferDetails,
  executeSaveTravelerDetails,
  type BookingAgentContext,
  type BookingToolDeps,
} from "../tools/bookingTools.js";
import type {
  BookedOrder,
  CheckoutSession,
  RankedFlight,
  SavedProfile,
} from "../types.js";

const NOW = Date.now();
const SOON = new Date(NOW + 20 * 60_000).toISOString();

const profile: SavedProfile = {
  id: "prof_1",
  phoneNumber: "whatsapp:+971500000001",
  title: "ms",
  givenName: "Test",
  familyName: "Traveler",
  dateOfBirth: "1990-02-03",
  gender: "f",
  email: "test@example.com",
  passportNumber: "A12345678",
  passportExpiry: "2035-01-01",
  nationality: "AE",
  defaultCheckedBags: 1,
  preferredLanguage: "en",
};

// A round trip with one paid bag in each direction: 200 + 2 x 30 + 5 concierge
const flight: RankedFlight = {
  rank: 1,
  offerId: "off_1",
  offerExpiresAt: SOON,
  airlineName: "Test Air",
  airlineIata: "TA",
  flightNumber: "TA1",
  originIata: "DXB",
  destinationIata: "LHR",
  departureTime: "2027-01-08T05:25:00",
  arrivalTime: "2027-01-08T09:19:00",
  durationMinutes: 474,
  stops: 0,
  checkedBagsIncluded: 0,
  fareRules: { refundable: false, changeable: false, changePenaltySummary: "Changes not permitted" },
  trueCost: {
    currency: "USD",
    baseFare: 200,
    mandatoryBagFee: 60,
    layoverPenaltyScore: 0,
    conciergeFee: 5,
    totalTrueCost: 265,
  },
  rankScore: 265,
};

function makeLiveOffer(overrides: Record<string, unknown> = {}) {
  const bag = (id: string, segmentId: string) => ({
    id,
    type: "baggage",
    maximum_quantity: 1,
    segment_ids: [segmentId],
    total_amount: "30.00",
    total_currency: "USD",
    metadata: { type: "checked" },
  });
  const slice = (id: string) => ({ segments: [{ id, passengers: [{ baggages: [] }] }] });
  return {
    id: "off_1",
    expires_at: SOON,
    total_amount: "200.00",
    total_currency: "USD",
    passengers: [{ id: "pas_1" }],
    slices: [slice("seg_out"), slice("seg_back")],
    available_services: [bag("bag_out", "seg_out"), bag("bag_back", "seg_back")],
    ...overrides,
  } as unknown as DuffelLiveOfferForOrder;
}

function makeSession(overrides: Partial<BookingAgentContext> = {}): BookingAgentContext {
  return {
    phoneNumber: profile.phoneNumber,
    language: "en",
    activeAgent: "booking_agent",
    savedProfile: profile,
    lastSearchCriteria: {
      originIata: "DXB",
      destinationIata: "LHR",
      departureDate: "2027-01-08",
      returnDate: "2027-01-15",
      cabinClass: "economy",
      checkedBags: 1,
    },
    lastRankedFlights: [structuredClone(flight)],
    activeCheckoutSessionId: null,
    latestOrderId: null,
    updatedAt: "",
    ...overrides,
  };
}

interface CheckoutCase {
  offer?: Record<string, unknown>;
  clicks?: number;
  orderErrors?: unknown[]; // One per attempt; undefined means success
  orderExistsAtDuffel?: boolean;
  saveFails?: boolean;
  savedOrders?: BookedOrder[];
}

async function runCheckout({ offer, clicks = 1, orderErrors = [], ...options }: CheckoutCase) {
  const checkout: CheckoutSession = {
    sessionId: "chk_1",
    token: "tok",
    phoneNumber: profile.phoneNumber,
    passengerId: profile.id,
    offerId: "off_1",
    flightSummary: { ...structuredClone(flight), requestedCheckedBags: 1 },
    status: "pending",
    checkoutUrl: "",
    createdAt: "",
    expiresAt: SOON,
  };
  const payloads: CreateOrder[] = [];
  const sent: string[] = [];
  let now = NOW;
  const order = {
    id: "ord_1",
    booking_reference: "PNR001",
    total_amount: "260.00",
    total_currency: "USD",
  };
  const deps: CheckoutRouteDeps = {
    getCheckoutSessionByToken: async () => ({ ...checkout }),
    updateCheckoutSessionStatus: async (_id, status) => {
      checkout.status = status;
    },
    switchCheckoutSessionStatus: async (_id, from, to) => {
      if (checkout.status !== from) return false;
      checkout.status = to;
      return true;
    },
    getSavedProfileByPhone: async () => profile,
    // A later search for 3 bags must not change what was agreed on this page
    getOrCreateSession: async () => {
      const session = makeSession();
      session.lastSearchCriteria!.checkedBags = 3;
      return session;
    },
    upsertSession: async (session) => session,
    saveBookedOrder: async (booked: BookedOrder) => {
      if (options.saveFails) throw new Error("database down");
      return booked;
    },
    getBookedOrdersByPhone: async () => options.savedOrders ?? [],
    getDuffelOfferById: async () => makeLiveOffer(offer),
    createDuffelOrder: async (payload) => {
      const error = orderErrors[payloads.length];
      payloads.push(payload);
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (error) throw error;
      return order;
    },
    findDuffelOrder: async () => (options.orderExistsAtDuffel ? order : null),
    sendWhatsApp: async (to, body) => {
      sent.push(body);
      return { sent: true, to };
    },
    nowMs: () => now,
  };

  const server = createApp({ checkoutDeps: deps }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const click = async () => {
    const res = await fetch(`${base}/api/confirm-booking`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "tok", acceptFareRules: true }),
    });
    return { http: res.status, body: (await res.json()) as Record<string, any> };
  };

  const together = await Promise.all(Array.from({ length: clicks }, click));
  const retry = await click();
  const open = async (atMs: number) => {
    now = atMs;
    const res = await fetch(`${base}/api/checkout/tok`);
    return { http: res.status, body: (await res.json()) as Record<string, any>, status: checkout.status };
  };
  const reopened = await open(NOW);
  const reopenedLater = await open(Date.parse(SOON) + 6 * 60_000);
  server.close();
  return { together, retry, reopened, reopenedLater, payloads, sent };
}

async function testCheckout() {
  // Both bags are bought, the charge matches the page, and private details stay private
  let run = await runCheckout({ clicks: 3 });
  assert.deepEqual(run.together.map((r) => r.http).sort(), [200, 409, 409]);
  assert.equal(run.retry.http, 409);
  assert.equal(run.payloads.length, 1);
  assert.equal(run.payloads[0].payments?.[0].amount, "260.00");
  assert.deepEqual(run.payloads[0].services, [
    { id: "bag_out", quantity: 1 },
    { id: "bag_back", quantity: 1 },
  ]);
  const json = JSON.stringify(run.together);
  assert.ok(!json.includes("A12345678") && !json.includes("1990-02-03"));

  // A different price or a missing bag books nothing
  for (const [offer, reason] of [
    [{ total_amount: "350.00" }, "price_changed"],
    [{ total_currency: "EUR" }, "price_changed"],
    [{ available_services: [] }, "bags_unavailable"],
  ] as const) {
    run = await runCheckout({ offer });
    assert.equal(run.together[0].http, 410);
    assert.equal(run.together[0].body.reason, reason);
    assert.equal(run.payloads.length, 0);
  }

  // No answer from Duffel: blocked, so a second click cannot buy a second ticket
  run = await runCheckout({ orderErrors: [new Error("timed out")] });
  assert.deepEqual([run.together[0].http, run.retry.http], [502, 409]);
  assert.equal(run.payloads.length, 1);
  // The link stays blocked while the airline may still answer, then says nothing was booked
  assert.deepEqual([run.reopened.http, run.reopened.status], [409, "failed"]);
  assert.deepEqual([run.reopenedLater.http, run.reopenedLater.status], [410, "expired"]);
  assert.equal(run.reopenedLater.body.reason, "not_issued");
  assert.equal(run.sent.length, 0);

  // No answer, but the order exists: treated as booked
  run = await runCheckout({ orderErrors: [new Error("timed out")], orderExistsAtDuffel: true });
  assert.equal(run.together[0].body.order.bookingReferencePNR, "PNR001");
  assert.equal(run.payloads.length, 1);

  // Duffel refused the order: the traveler can try again
  const refused = { meta: { status: 422 }, errors: [{ message: "invalid" }] };
  run = await runCheckout({ orderErrors: [refused] });
  assert.deepEqual([run.together[0].http, run.retry.http], [502, 200]);

  // A database problem after ticketing still shows the PNR and blocks another purchase
  run = await runCheckout({ saveFails: true });
  assert.equal(run.together[0].body.order.bookingReferencePNR, "PNR001");
  assert.equal(run.retry.http, 409);
  assert.equal(run.payloads.length, 1);

  // An older link shows its own booking, not the newest one
  const booking = (offerId: string, pnr: string) =>
    ({ id: pnr, bookingReferencePNR: pnr, flight: { ...flight, offerId } }) as BookedOrder;
  run = await runCheckout({ savedOrders: [booking("off_9", "NEWEST"), booking("off_1", "MINE01")] });
  assert.equal(run.reopened.body.existingOrder.bookingReferencePNR, "MINE01");
}

async function testInterruptedPayment() {
  const checkout: CheckoutSession = {
    sessionId: "chk_1", token: "tok", phoneNumber: profile.phoneNumber, passengerId: profile.id,
    offerId: "off_1", flightSummary: flight, status: "failed", checkoutUrl: "",
    createdAt: "", expiresAt: SOON,
  };
  const order = { id: "ord_1", booking_reference: "PNR001", total_amount: "260.00", total_currency: "USD" };
  const settle = async (overrides: Partial<CheckoutRecoveryDeps>, nowMs = NOW) => {
    const saved: BookedOrder[] = [];
    let status = "failed";
    const result = await settleFailedCheckout(checkout, {
      getSavedProfileByPhone: async () => profile,
      getBookedOrdersByPhone: async () => [],
      saveBookedOrder: async (booked) => {
        saved.push(booked);
        return booked;
      },
      updateCheckoutSessionStatus: async (_id, next) => {
        status = next;
      },
      findDuffelOrder: async () => null,
      nowMs: () => nowMs,
      ...overrides,
    });
    return { result: result.status, status, saved };
  };
  const later = Date.parse(SOON) + 6 * 60_000;

  // The airline issued the ticket: it is saved
  const booked = await settle({ findDuffelOrder: async () => order });
  assert.deepEqual([booked.result, booked.status], ["booked", "confirmed"]);
  assert.equal(booked.saved[0].bookingReferencePNR, "PNR001");
  // Already saved: not saved twice
  const savedOrder = booked.saved[0];
  assert.equal((await settle({ getBookedOrdersByPhone: async () => [savedOrder] })).saved.length, 0);
  // "No ticket" is said only when it is certain
  assert.deepEqual([(await settle({})).result, (await settle({}, later)).status], ["unknown", "expired"]);
  const down = async () => {
    throw new Error("Duffel is down");
  };
  assert.deepEqual((await settle({ findDuffelOrder: down }, later)).status, "failed");
}

function makeToolDeps(
  resolveFlight: (flight: RankedFlight) => SelectionResult,
  offer: Record<string, unknown> = {}
) {
  const links: CheckoutSession[] = [];
  const profiles: SavedProfile[] = [];
  const deps: BookingToolDeps = {
    resolveFlight: async (picked) => resolveFlight(picked),
    saveProfile: async (saved) => {
      profiles.push(saved);
      return saved;
    },
    expirePendingCheckoutSessions: async (phone) => {
      for (const link of links) {
        if (link.phoneNumber === phone && link.status === "pending") link.status = "expired";
      }
    },
    getDuffelOfferById: async (id) => ({ ...makeLiveOffer(offer), id }),
    getSavedProfileByPhone: async () => null,
    createCheckoutSession: async (checkout) => {
      links.push(checkout);
      return checkout;
    },
    upsertSession: async (session) => session,
    nowMs: () => NOW,
    getBaseUrl: () => "https://example.test",
  };
  return { deps, links, profiles };
}

const pickFirst = { offerId: null, optionRank: 1 };

async function testOfferRefreshInAgent2() {
  // Expired offer, same price: refreshed silently and the link uses the new offer
  const refreshed = { ...flight, offerId: "off_2" };
  let { deps, links } = makeToolDeps(() => ({
    status: "confirmed",
    flight: refreshed,
    refreshed: true,
  }));
  let session = makeSession();
  let details = await executeGetOfferDetails(pickFirst, session, deps);
  assert.equal(details.readyForCheckout, true);
  assert.equal(details.offerId, "off_2");
  await executeCreateCheckoutLink({ offerId: "off_2" }, session, deps);
  assert.equal(links[0].offerId, "off_2");
  assert.equal(links[0].flightSummary.requestedCheckedBags, 1);

  // New price: no link until the traveler answers in a later message
  const dearer = {
    ...refreshed,
    trueCost: { ...flight.trueCost, baseFare: 235, totalTrueCost: 300 },
  };
  ({ deps, links } = makeToolDeps((picked) =>
    picked.trueCost.totalTrueCost === 300
      ? { status: "confirmed", flight: picked, refreshed: false }
      : { status: "price_changed", flight: dearer, previousTotal: 265, previousCurrency: "USD" }
  ));
  session = makeSession();
  details = await executeGetOfferDetails(pickFirst, session, deps);
  assert.equal(details.readyForCheckout, false);
  assert.deepEqual([details.priceChange?.previousTotal, details.priceChange?.newTotal], [265, 300]);
  assert.equal((await executeCreateCheckoutLink({ offerId: "off_2" }, session, deps)).created, false);
  session.priceChangedThisTurn = false; // Reset at the start of the next message
  assert.equal((await executeCreateCheckoutLink({ offerId: "off_2" }, session, deps)).created, true);
  assert.equal(links[0].flightSummary.trueCost.totalTrueCost, 300);

  // Flight gone: the alternatives become the options to choose from
  const other = { ...flight, offerId: "off_3" };
  ({ deps } = makeToolDeps(() => ({ status: "unavailable", alternatives: [other] })));
  session = makeSession();
  details = await executeGetOfferDetails(pickFirst, session, deps);
  assert.equal(details.alternatives?.[0].offerId, "off_3");
  assert.equal(session.lastRankedFlights[0].offerId, "off_3");

  // Extra bag not sold: ask first, then drop it from the price
  ({ deps, links } = makeToolDeps(
    (picked) => ({ status: "confirmed", flight: picked, refreshed: false }),
    { available_services: [] }
  ));
  session = makeSession();
  let link = await executeCreateCheckoutLink({ offerId: "off_1" }, session, deps);
  assert.equal(link.extraBagsUnavailable, true);
  link = await executeCreateCheckoutLink(
    { offerId: "off_1", continueWithoutExtraBags: true },
    session,
    deps
  );
  assert.equal(link.totalTrueCost, 205);
  assert.equal(links[0].flightSummary.requestedCheckedBags, 0);
}

const replyOf = (result: object) => String((result as { replyText?: string }).replyText);

async function testNewTraveler() {
  const { deps, links, profiles } = makeToolDeps((picked) => ({
    status: "confirmed",
    flight: picked,
    refreshed: false,
  }));
  const details = {
    title: "mr",
    givenName: "Omar",
    familyName: "Khaled",
    dateOfBirth: "1992-11-03",
    email: "omar@example.com",
  };
  const session = makeSession({ savedProfile: null });

  // Invented details are refused
  session.userMessages = ["Option 1", "I'm Omar"];
  const refused = await executeSaveTravelerDetails(details, session, deps);
  assert.equal(refused.saved, false);
  assert.equal(profiles.length, 0);

  // Details written by the traveler, with Arabic digits in the date, are saved
  session.userMessages = ["Mr Omar Khaled, ٣ نوفمبر ١٩٩٢, omar@example.com", "Option 1"];
  assert.equal((await executeSaveTravelerDetails(details, session, deps)).saved, true);
  assert.equal(profiles[0].phoneNumber, session.phoneNumber);
  assert.equal(profiles[0].gender, "m");
  assert.equal((await executeGetOfferDetails(pickFirst, session, deps)).readyForCheckout, true);

  // The link waits until the traveler has checked the details in a later message
  const offer = { offerId: "off_1" };
  assert.equal((await executeCreateCheckoutLink(offer, session, deps)).created, false);
  session.detailsSavedThisTurn = false; // Reset at the start of the next message
  assert.equal((await executeCreateCheckoutLink(offer, session, deps)).created, true);

  // A second link turns the first one off, so the trip cannot be paid twice
  assert.equal((await executeCreateCheckoutLink(offer, session, deps)).created, true);
  assert.deepEqual(links.map((link) => link.status), ["expired", "pending"]);

  // Someone else's details never replace a saved profile
  session.userMessages = ["book for Sara Ali, sara@example.com"];
  const other = await executeSaveTravelerDetails(
    { givenName: "Sara", familyName: "Ali", email: "sara@example.com" },
    session,
    deps
  );
  assert.equal(other.saved, false);
  assert.match(replyOf(other), /only book for Omar Khaled/);
  assert.equal(profiles.length, 1);

  // A mistake can be corrected, and the traveler checks the details again before paying
  const correct = async (message: string, changes: TravelerDetails) => {
    session.userMessages = [message, ...(session.userMessages ?? [])];
    session.detailsSavedThisTurn = false;
    return executeSaveTravelerDetails(changes, session, deps);
  };
  const fixed = await correct("no, my birth date is 4 November 1992", { dateOfBirth: "1992-11-04" });
  assert.equal(fixed.saved, true);
  assert.match(replyOf(fixed), /4 November 1992/);
  assert.equal(session.savedProfile?.dateOfBirth, "1992-11-04");
  assert.equal((await executeCreateCheckoutLink(offer, session, deps)).created, false);
  // The old date from an earlier message does not come back
  assert.equal((await correct("yes", { dateOfBirth: "1992-11-03" })).saved, false);
  assert.equal(session.savedProfile?.dateOfBirth, "1992-11-04");
  const link = await executeCreateCheckoutLink(offer, session, deps);
  assert.match(replyOf(link), /4 November 1992/);

  // Children, impossible dates and non-Latin names are refused
  session.savedProfile = null;
  for (const bad of [
    { dateOfBirth: "2020-11-03" },
    { dateOfBirth: "1992-02-31" },
    { givenName: "عمر" },
  ]) {
    session.userMessages = [`Mr Omar عمر Khaled 3/11/1992 3/11/2020 31/2/1992 omar@example.com`];
    const result = await executeSaveTravelerDetails({ ...details, ...bad }, session, deps);
    assert.equal(result.saved, false, JSON.stringify(bad));
  }
}

async function testHandoff() {
  const calls: string[] = [];
  let stored = makeSession();
  let selectedFlight: RankedFlight | null = null;
  let returnToSearch = true;
  const turn = { history: [], modelUsed: "fake", latencyMs: 1 };
  const deps: OrchestratorDeps = {
    getOrCreateSession: async () => structuredClone(stored),
    upsertSession: async (session) => (stored = structuredClone(session)),
    loadHistory: async () => [],
    appendTurn: async (_phone, role, agent) => {
      calls.push(`${role}:${agent}`);
    },
    clearHistory: async () => {},
    runSearchAgent: async () => ({
      ...turn,
      reply: "search reply",
      session: structuredClone(stored),
      selectedFlight,
      searchLatenciesMs: [],
    }),
    runBookingAgent: async (session) => ({
      ...turn,
      reply: "booking reply",
      session,
      returnToSearch,
      toolCalls: [],
    }),
  };

  // A new trip while Agent 2 is active is answered by Agent 1 and stays there
  const result = await handleIncomingUserMessage("p", "Dubai to Paris on 5 January", deps);
  assert.ok(result.reply.endsWith("search reply"));
  assert.equal(stored.activeAgent, "search_agent");
  assert.deepEqual(calls, ["user:search_agent", "assistant:search_agent"]);

  // Picking a flight with Agent 1 sends the next message to Agent 2
  selectedFlight = flight;
  await handleIncomingUserMessage("p", "the cheaper one", deps);
  returnToSearch = false;
  assert.equal((await handleIncomingUserMessage("p", "yes", deps)).reply, "booking reply");
}

function testWebhookSignature() {
  const unsigned = { header: () => undefined, body: {} } as unknown as Request;
  const saved = { ...process.env };
  delete process.env.NODE_ENV;
  delete process.env.VERCEL;
  delete process.env.RENDER;
  process.env.TWILIO_VALIDATE_SIGNATURE = "false";
  assert.equal(validateTwilioWebhookRequest(unsigned), true, "local testing stays easy");
  for (const [name, value] of [["NODE_ENV", "production"], ["VERCEL", "1"], ["RENDER", "true"]]) {
    process.env[name] = value;
    process.env.TWILIO_AUTH_TOKEN = "";
    assert.equal(validateTwilioWebhookRequest(unsigned), false, name);
    process.env.TWILIO_AUTH_TOKEN = "token";
    assert.equal(validateTwilioWebhookRequest(unsigned), false, name);
    delete process.env[name];
  }
  process.env = saved;
}

async function main() {
  await testCheckout();
  await testInterruptedPayment();
  await testOfferRefreshInAgent2();
  await testNewTraveler();
  await testHandoff();
  testWebhookSignature();
  console.log("All booking safety tests passed.");
}

main().catch((err) => {
  console.error("Booking safety tests failed:", err);
  process.exit(1);
});
