// src/scripts/testBookingSafety.ts
// Offline tests for checkout, Agent 2 hand-off, new travelers and webhook signatures.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Request } from "express";
import type { CreateOrder, SeatMap } from "@duffel/api/types";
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
import { runBookingAgentWithSession } from "../agents/bookingAgent.js";
import { withDisruptionCare } from "../services/disruptionCare.js";
import { hasInventedLink } from "../services/replyCheck.js";
import { asksForSeat } from "../services/travelerEvidence.js";
import type { SelectionResult } from "../services/offerRefresh.js";
import {
  createBookingTools,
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

/** Outbound: 1A costs 20, 1B is free, 1C is taken, 1D is for someone else. Return: 2A costs 30. */
function makeSeatMaps(): SeatMap[] {
  const seat = (designator: string, amount?: string, passengerId = "pas_1", currency = "USD") => ({
    type: "seat",
    designator,
    name: "Standard seat",
    disclosures: [],
    available_services: amount
      ? [{ id: `seat_${designator}`, passenger_id: passengerId, total_amount: amount, total_currency: currency }]
      : [],
  });
  const map = (segmentId: string, elements: unknown[]) => ({
    id: `sea_${segmentId}`,
    slice_id: "",
    segment_id: segmentId,
    cabins: [
      {
        aisles: 1,
        rows: [
          { sections: [{ elements: [{ type: "exit_row" }] }, { elements: [{ type: "exit_row" }] }] },
          { sections: [{ elements }, { elements: [{ type: "empty" }] }] },
        ],
      },
    ],
  });
  return [
    map("seg_back", [seat("2A", "30.00"), seat("2B", "30.00", "pas_1", "EUR")]),
    map("seg_out", [seat("1A", "20.00"), seat("1B", "0.00"), seat("1C"), seat("1D", "20.00", "pas_2")]),
  ] as unknown as SeatMap[];
}

interface CheckoutCase {
  offer?: Record<string, unknown>;
  clicks?: number;
  orderErrors?: unknown[]; // One per attempt; undefined means success
  orderExistsAtDuffel?: boolean;
  saveFails?: boolean;
  savedOrders?: BookedOrder[];
  seatRequest?: Record<string, unknown>; // Extra fields sent with the payment
  seatMapFails?: boolean;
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
    switchCheckoutSessionStatus: async (_id, from, to, flightSummary) => {
      if (checkout.status !== from) return false;
      checkout.status = to;
      if (flightSummary) checkout.flightSummary = flightSummary;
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
    getSeatMaps: async () => {
      if (options.seatMapFails) throw new Error("Duffel is down");
      return makeSeatMaps();
    },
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
      body: JSON.stringify({ token: "tok", acceptFareRules: true, ...options.seatRequest }),
    });
    return { http: res.status, body: (await res.json()) as Record<string, any> };
  };

  const seatsRes = await fetch(`${base}/api/checkout/tok/seats`);
  const seats = (await seatsRes.json()) as Record<string, any>;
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
  return { seats, together, retry, reopened, reopenedLater, payloads, sent, checkout };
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

async function testDisruptionCare() {
  // Never added unless asked for, and the page starts without it
  let run = await runCheckout({});
  assert.equal(run.together[0].body.order.totalPaid, 265);
  assert.equal(run.together[0].body.order.flight.disruptionCare, undefined);

  // $7 for the traveler, nothing more for the airline
  run = await runCheckout({ seatRequest: { disruptionCare: true, expectedTotal: 272 } });
  assert.equal(run.together[0].body.order.totalPaid, 272);
  assert.equal(run.together[0].body.order.flight.disruptionCare, "bought");
  assert.equal(run.payloads[0].payments?.[0].amount, "260.00");
  assert.match(run.sent[0], /Disruption care: included/);

  // With seats, both are in the total
  const seatServiceIds = ["seat_2A", "seat_1A"];
  run = await runCheckout({ seatRequest: { seatServiceIds, disruptionCare: true, expectedTotal: 332 } });
  assert.equal(run.together[0].body.order.totalPaid, 332);
  assert.equal(run.payloads[0].payments?.[0].amount, "310.00");

  // A total the traveler did not see books nothing
  for (const seatRequest of [{ disruptionCare: true }, { disruptionCare: true, expectedTotal: 265 }]) {
    run = await runCheckout({ seatRequest });
    assert.deepEqual([run.together[0].http, run.together[0].body.reason], [409, "total_changed"]);
    assert.equal(run.payloads.length, 0);
  }
  run = await runCheckout({ seatRequest: { disruptionCare: "yes" } });
  assert.equal(run.together[0].http, 400);

  // Refused payment: the page starts again without it, and a retry charges it once
  const refused = { meta: { status: 422 }, errors: [{ message: "invalid" }] };
  run = await runCheckout({
    orderErrors: [refused, refused],
    seatRequest: { disruptionCare: true, expectedTotal: 272 },
  });
  assert.deepEqual([run.together[0].http, run.retry.http], [502, 502]);
  assert.equal(run.reopened.body.flightSummary.trueCost.totalTrueCost, 265);
  assert.equal(run.reopened.body.flightSummary.disruptionCare, undefined);
  assert.equal(run.reopened.body.carePrice, 7);

  // Business and first class: included, never charged
  const premium = { ...structuredClone(flight), disruptionCare: "included" as const };
  for (const wanted of [true, false]) assert.deepEqual(withDisruptionCare(premium, wanted), premium);
}

async function testSeats() {
  // The map shows our fee inside the price, in travel order, and only seats this traveler can buy
  const picked = { seatServiceIds: ["seat_2A", "seat_1A"], expectedTotal: 325 };
  let run = await runCheckout({ clicks: 3, seatRequest: picked });
  assert.equal(run.seats.feePerSeat, 5);
  assert.deepEqual(run.seats.flights.map((f: { segmentId: string }) => f.segmentId), ["seg_out", "seg_back"]);
  assert.deepEqual(
    run.seats.flights[0].rows[1].sections[0].map((cell: Record<string, unknown>) => [cell.designator, cell.price]),
    [["1A", 25], ["1B", 0], ["1C", undefined], ["1D", undefined]]
  );
  assert.equal(run.seats.flights[0].rows[0].exit, true);

  // 265 for the trip + 25 + 35. The airline gets its own prices only: 260 + 20 + 30
  assert.deepEqual(run.together.map((r) => r.http).sort(), [200, 409, 409]);
  assert.equal(run.payloads.length, 1);
  assert.equal(run.payloads[0].payments?.[0].amount, "310.00");
  assert.deepEqual(run.payloads[0].services?.map((s) => s.id), ["bag_out", "bag_back", "seat_2A", "seat_1A"]);
  const paid = run.together.find((r) => r.http === 200)!;
  assert.equal(paid.body.order.totalPaid, 325);
  assert.match(run.sent[0], /Seats: 1A \(.*\), 2A \(/);
  assert.equal(run.sent.length, 1);

  // A free seat costs nothing
  run = await runCheckout({ seatRequest: { seatServiceIds: ["seat_1B"], expectedTotal: 265 } });
  assert.equal(run.together[0].body.order.totalPaid, 265);
  assert.equal(run.payloads[0].payments?.[0].amount, "260.00");

  // Taken, someone else's, another currency, two on one flight, or not the total on the page
  for (const seatRequest of [
    { seatServiceIds: ["seat_1C"], expectedTotal: 265 },
    { seatServiceIds: ["seat_1D"], expectedTotal: 290 },
    { seatServiceIds: ["seat_2B"], expectedTotal: 300 },
    { seatServiceIds: ["seat_1A", "seat_1B"], expectedTotal: 290 },
    { seatServiceIds: ["seat_1A"], expectedTotal: 285 },
    { seatServiceIds: ["seat_1A"] },
  ]) {
    run = await runCheckout({ seatRequest });
    assert.deepEqual([run.together[0].http, run.together[0].body.reason], [409, "seat_unavailable"]);
    assert.equal(run.payloads.length, 0);
    assert.deepEqual([run.reopened.http, run.reopened.status], [200, "pending"], "they can try again");
  }
  run = await runCheckout({ seatMapFails: true, seatRequest: picked });
  assert.deepEqual([run.seats.flights, run.together[0].http, run.payloads.length], [[], 409, 0]);
  run = await runCheckout({ seatMapFails: true });
  assert.equal(run.together[0].http, 200, "a trip without seats can still be booked");
  for (const seatServiceIds of ["seat_1A", [1], ["seat_1A", "seat_1A"], Array(9).fill("x")]) {
    run = await runCheckout({ seatRequest: { seatServiceIds, expectedTotal: 290 } });
    assert.equal(run.together[0].http, 400);
  }

  // Interrupted payment: the seats are saved with the link, so the booking is recorded in full
  run = await runCheckout({ orderErrors: [new Error("timed out")], seatRequest: picked });
  assert.equal(run.together[0].http, 502);
  assert.equal(run.checkout.flightSummary.trueCost.totalTrueCost, 325);
  // Refused payment: the page starts again without the old seats, and a retry charges them once
  const refused = { meta: { status: 422 }, errors: [{ message: "invalid" }] };
  run = await runCheckout({ orderErrors: [refused, refused], seatRequest: picked });
  assert.deepEqual([run.together[0].http, run.retry.http], [502, 502]);
  assert.equal(run.payloads[1].payments?.[0].amount, "310.00");
  assert.equal(run.reopened.body.flightSummary.trueCost.totalTrueCost, 265);
  assert.equal(run.reopened.body.flightSummary.seats, undefined);
}

async function testSeatReplies() {
  const confirmed = (picked: RankedFlight): SelectionResult => ({ status: "confirmed", flight: picked, refreshed: false });
  const link = async (maps: SeatMap[] | null, message: string) => {
    const { deps } = makeToolDeps(confirmed, {}, maps ?? []);
    if (!maps) deps.getSeatMaps = async () => { throw new Error("slow"); };
    const session = makeSession({ userMessages: [message] });
    const details = await executeGetOfferDetails(pickFirst, session, deps);
    const result = await executeCreateCheckoutLink({ offerId: "off_1" }, session, deps);
    return { choice: details.seatChoice ?? "", reply: String(result.replyText) };
  };
  let answer = await link(makeSeatMaps(), "1");
  assert.match(answer.choice, /^Available/);
  assert.match(answer.reply, /You can choose your seat on the same page/);
  answer = await link([], "Option 1, window seat please");
  assert.match(answer.choice, /^Not available/);
  assert.match(answer.reply, /no seat choice here/);
  assert.doesNotMatch((await link([], "1")).reply, /seat/i, "nothing about seats unless asked");
  answer = await link(null, "I want an aisle seat");
  assert.match(answer.choice, /^Unknown/);
  assert.doesNotMatch(answer.reply, /seat/i);

  for (const text of [
    "Can I choose my seat?", "flight to London tomorrow, window seat", "I want to sit next to the window",
    "ابي اختار مقعد", "عايز كرسي جنب الشباك", "ممكن أختار الكرسي؟", "أبي مقعد عند النافذة",
  ]) assert.equal(asksForSeat([text]), true, text);
  for (const text of ["2 seats to London", "Dubai to London on Friday morning", "ابي رحلة لندن بكرة", "Option 1"]) {
    assert.equal(asksForSeat([text]), false, text);
  }
}

/** The model once sent a payment link made from the offer ID instead of calling the tool. */
async function testInventedLink() {
  const real = `https://najm.test/checkout/${"a".repeat(32)}`;
  assert.equal(hasInventedLink(`Pay here: ${real}.`, real), false);
  assert.equal(hasInventedLink("No link here", ""), false);
  assert.equal(hasInventedLink(`Pay here: ${real}`, ""), true);
  const fake = "https://najm.test/checkout/off_1";
  assert.equal(hasInventedLink(`Pay here: ${fake}`, fake), true, "an old made-up link stays wrong");

  const requests: { tool_choice?: unknown }[] = [];
  let obeys = true;
  const model = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { tool_choice?: unknown };
      requests.push(request);
      const forced = typeof request.tool_choice === "object";
      const message = forced && obeys
        ? { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: {
            name: "create_checkout_link", arguments: '{"offerId":"off_1","continueWithoutExtraBags":false}' } }] }
        : { role: "assistant", content: `Tap to pay: ${fake}` };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "1", object: "chat.completion", created: 0, model: "fake",
        choices: [{ index: 0, finish_reason: "stop", message }] }));
    });
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  process.env.GEMINI_API_KEY = "fake";
  process.env.GEMINI_BASE_URL = `http://127.0.0.1:${(model.address() as AddressInfo).port}/`;
  try {
    const confirmed = (picked: RankedFlight): SelectionResult => ({ status: "confirmed", flight: picked, refreshed: false });
    const send = async () => {
      const { deps } = makeToolDeps(confirmed);
      return runBookingAgentWithSession(makeSession(), "Option 1", [], {
        toolsOverride: Object.values(createBookingTools(deps)),
        persistSession: false,
      });
    };
    const fixed = await send();
    assert.equal(requests.length, 2);
    assert.deepEqual(fixed.toolCalls, ["create_checkout_link"]);
    assert.match(fixed.reply, /\/checkout\/[\w-]{32}\nThe link works until \d\d:\d\d Dubai time/);
    assert.ok(!fixed.reply.includes(fake));

    obeys = false;
    assert.match((await send()).reply, /^I couldn't create the payment link/);
  } finally {
    model.close();
  }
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
  offer: Record<string, unknown> = {},
  seatMaps: SeatMap[] = []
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
    getSeatMaps: async () => seatMaps,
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
  assert.equal(link.totalTrueCost, 206, "the fee for the bag is dropped too");
  assert.equal(links[0].flightSummary.trueCost.conciergeFee, 6);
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

  // Asking for a person gets the support email and leaves the booking where it was
  const { activeAgent } = stored;
  const support = await handleIncomingUserMessage("p", "I want to talk to a real person", deps);
  assert.match(support.reply, /ahmmed\.dev@gmail\.com/);
  assert.equal(stored.activeAgent, activeAgent);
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
  await testSeats();
  await testDisruptionCare();
  await testSeatReplies();
  await testInventedLink();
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
