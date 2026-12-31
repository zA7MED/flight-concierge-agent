// testAgent3.mts
// Offline tests for Agent 3. Duffel and Supabase are faked, so nothing is booked or saved.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

type Row = Record<string, any>;
const tables: Record<string, Row[]> = {
  orders: [],
  disruption_events: [],
  disruption_rebookings: [],
  profiles: [],
  disruption_alerts: [],
  sessions: [],
  session_messages: [],
};
let alertsTableMissing = false;

function canonicalizeJsonb(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalizeJsonb);
  if (val !== null && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))) {
      if (obj[k] !== undefined) out[k] = canonicalizeJsonb(obj[k]);
    }
    return out;
  }
  return val;
}

// Minimal Supabase REST stand-in: select, insert, upsert and conditional update
const supabase = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const table = tables[url.pathname.split("/").pop() ?? ""];
    const reply = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (table === tables.disruption_alerts && alertsTableMissing) {
      return reply(404, { code: "PGRST205", message: "table not found" });
    }
    const filters = [...url.searchParams].filter(([, value]) => /^(eq|lt|like)\./.test(value));
    let matches = table.filter((row) =>
      filters.every(([column, value]) =>
        value.startsWith("lt.")
          ? String(row[column]) < value.slice(3)
          : value.startsWith("like.")
            ? String(row[column]).startsWith(value.slice(5).replace(/%$/, ""))
            : String(row[column]) === value.slice(3)
      )
    );
    const [orderBy, direction] = (url.searchParams.get("order") ?? "").split(".");
    if (orderBy) {
      const sign = direction === "desc" ? -1 : 1;
      matches = [...matches].sort((a, b) => sign * String(a[orderBy]).localeCompare(String(b[orderBy])));
    }
    matches = matches.slice(0, Number(url.searchParams.get("limit") ?? Infinity));
    let rows = matches;
    if (req.method === "PATCH") {
      matches.forEach((row) => Object.assign(row, canonicalizeJsonb(JSON.parse(body))));
    } else if (req.method === "DELETE") {
      matches.forEach((row) => table.splice(table.indexOf(row), 1));
    } else if (req.method === "POST") {
      rows = [canonicalizeJsonb(JSON.parse(body))].flat() as Row[];
      const isUpsert = String(req.headers.prefer ?? "").includes("merge-duplicates");
      if (!isUpsert && rows.some((row) => row.id && table.some((r) => r.id === row.id))) {
        return reply(409, { code: "23505", message: "duplicate key" });
      }
      for (const row of rows) {
        // The real table fills in created_at itself
        if (table === tables.session_messages) {
          row.created_at ??= new Date(Date.now() + table.length).toISOString();
        }
        const key = row.id !== undefined ? "id" : table === tables.sessions ? "phone_number" : null;
        const existing = key ? table.find((r) => r[key] === row[key]) : undefined;
        if (existing) Object.assign(existing, row);
        else table.push(row);
      }
    }
    const single = (req.headers.accept ?? "").includes("pgrst.object");
    reply(200, single ? rows[0] ?? null : rows);
  });
});
await new Promise<void>((resolve) => supabase.listen(0, "127.0.0.1", resolve));
process.env.SUPABASE_URL = `http://127.0.0.1:${(supabase.address() as AddressInfo).port}`;
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake";
process.env.DUFFEL_ACCESS_TOKEN = "duffel_test_fake";
process.env.GEMINI_API_KEY = ""; // Forces the deterministic alert

// Fake WhatsApp, so a developer's real keys in .env never message anyone
process.env.WHATSAPP_PROVIDER = "meta";
process.env.META_WHATSAPP_ACCESS_TOKEN = "fake";
process.env.META_WHATSAPP_PHONE_NUMBER_ID = "123";
let whatsappSent: Row[] = [];
let onWhatsApp: () => Response | Promise<Response> = () =>
  Response.json({ messages: [{ id: "wamid.1" }] });
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith("https://graph.facebook.com/")) return realFetch(input, init);
  whatsappSent.push(JSON.parse(String(init?.body)));
  return onWhatsApp();
};

const { getDuffelClient } = await import("./src/config/duffel.js");
const { runDisruptionAgent, confirmDisruptionRebooking, getOrderTimeoutMs } = await import(
  "./src/agents/disruptionAgent.js"
);

const profile = {
  id: "prof_1",
  phoneNumber: "whatsapp:+971500000001",
  title: "ms",
  givenName: "Test",
  familyName: "Lead",
  dateOfBirth: "1990-02-03",
  gender: "f",
  email: "lead@example.com",
  passportNumber: null,
  passportExpiry: null,
  nationality: null,
  defaultCheckedBags: 1,
  preferredLanguage: "ar",
};

function makeOffer(id: string, flightNumber: string, departure: string, price: string, bags = 1, pax = 1) {
  const checked = bags > 0 ? [{ type: "checked", quantity: bags }] : [];
  return {
    id,
    partial: false,
    expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    created_at: new Date().toISOString(),
    total_amount: price,
    total_currency: "USD",
    owner: { name: "Test Air", iata_code: flightNumber.slice(0, 2) },
    conditions: { refund_before_departure: null, change_before_departure: null },
    passenger_identity_documents_required: false,
    passengers: Array.from({ length: pax }, (_, i) => ({ id: `pas_${i}` })),
    slices: [
      {
        duration: "PT7H",
        segments: [
          {
            origin: { iata_code: "DXB" },
            destination: { iata_code: "LHR" },
            departing_at: `${departure}:00`,
            arriving_at: `${departure.slice(0, 11)}23:00:00`,
            marketing_carrier: { iata_code: flightNumber.slice(0, 2) },
            marketing_carrier_flight_number: flightNumber.slice(2),
            passengers: Array.from({ length: pax }, () => ({
              cabin_class: "economy",
              baggages: checked,
            })),
          },
        ],
      },
    ],
  };
}

const DAY = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
let inventory: ReturnType<typeof makeOffer>[] = [];
let created: Row[] = [];
let onCreate: (order: Row) => void = () => {};
let livePrices: Record<string, string> = {}; // Lookup prices that differ from the search price

const duffel = getDuffelClient() as any;
duffel.offerRequests.create = async ({ slices }: Row) => ({
  data: {
    id: "orq_1",
    offers: inventory.filter((o) =>
      o.slices[0].segments[0].departing_at.startsWith(slices[0].departure_date)
    ),
  },
});
duffel.offers.get = async (id: string) => {
  const offer = inventory.find((o) => o.id === id);
  if (!offer) throw { meta: { status: 404 }, errors: [{ code: "not_found", message: "" }] };
  return { data: { ...offer, total_amount: livePrices[id] ?? offer.total_amount } };
};
duffel.orders.list = async () => ({ data: created });
duffel.orders.create = async (payload: Row) => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  const offer = inventory.find((o) => o.id === payload.selected_offers[0])!;
  const order = {
    id: `ord_${created.length + 1}`,
    booking_reference: `PNR${created.length + 1}`,
    total_amount: payload.payments[0].amount,
    total_currency: "USD",
    owner: offer.owner,
    slices: offer.slices,
    passengers: payload.passengers,
    metadata: payload.metadata,
  };
  onCreate(order);
  created.push(order);
  return { data: order };
};

async function disrupt(pax = 1, extra: Row = {}) {
  return runDisruptionAgent({
    orderId: "original",
    status: "CANCELLED",
    passengerCount: pax,
    ...extra,
  });
}

function reset(pax = 1) {
  created = [];
  whatsappSent = [];
  onWhatsApp = () => Response.json({ messages: [{ id: "wamid.1" }] });
  livePrices = {};
  onCreate = () => {};
  Object.values(tables).forEach((rows) => rows.splice(0));
  inventory = [
    makeOffer("off_cancelled", "BA1516", `${DAY}T05:25`, "200.00", 1, pax),
    makeOffer("off_a", "QR0001", `${DAY}T06:50`, "300.00", 1, pax),
    makeOffer("off_b", "LH0631", `${DAY}T09:00`, "290.00", 0, pax),
  ];
  tables.orders.push({
    id: "original",
    duffel_order_id: "ord_original",
    booking_reference_pnr: "OLDPNR",
    phone_number: profile.phoneNumber,
    passenger: profile,
    flight: {
      flightNumber: "BA 1516",
      airlineIata: "BA",
      originIata: "DXB",
      destinationIata: "LHR",
      departureTime: `${DAY}T05:25:00`,
      arrivalTime: `${DAY}T09:19:00`,
      stops: 0,
      checkedBagsIncluded: 1,
      trueCost: { totalTrueCost: 205, mandatoryBagFee: 0 },
    },
    total_paid: 205,
    currency: "USD",
    status: "confirmed",
    created_at: new Date().toISOString(),
  });
}

const confirm = (disruptionEventId: string, offerId: string, extra: Row = {}) =>
  confirmDisruptionRebooking({ disruptionEventId, offerId, ...extra });
const originalStatus = () => tables.orders.find((o) => o.id === "original")!.status;

// Options and alerts
reset();
let event = await disrupt();
assert.deepEqual(event.options.map((o) => o.offerId).sort(), ["off_a", "off_b"]);
const noBag = event.options.find((o) => o.offerId === "off_b")!;
assert.equal(noBag.costBreakdown.missingBagCost, 35);
assert.match(noBag.baggageIncluded, /NOT included/);
assert.match(event.aiAlert!, /مرحباً/);
assert.ok(event.aiAlert!.includes(`${DAY} 06:50`) && !event.aiAlert!.includes("UTC"));

// The alert reaches the traveler on WhatsApp once, without booking
assert.deepEqual(event.whatsappAlert, { sent: true, repeat: false, reason: null });
assert.equal(whatsappSent.length, 1);
assert.equal(whatsappSent[0].to, "971500000001");
assert.equal(whatsappSent[0].text.body, event.aiAlert);
assert.match(event.aiAlert!, /لن نحجز أي شيء قبل موافقتك/);
for (const [i, option] of event.options.entries()) {
  assert.ok(event.aiAlert!.split(`*${i + 1}. `)[1].split("\n")[0].includes(option.airline));
}
assert.equal(created.length, 0);
assert.ok(tables.disruption_events[0].logs.some((l: string) => l.includes("Alert sent")));

reset();
let other = await disrupt(1, { language: "en" });
assert.match(other.aiAlert!, /Nothing is booked until you confirm/);
assert.match(other.aiAlert!, /Checked bags: 0 \(1 fewer than you booked\)/);

// One traveler is not a group
assert.match(other.aiAlert!, /These are the best replacements:/);
reset(2);
assert.match((await disrupt(2, { language: "en" })).aiAlert!, /replacements for 2 travelers:/);

// A flight that leaves before the booked one is never a replacement, whatever its price
const NEXT_DAY = new Date(Date.parse(DAY) + 86_400_000).toISOString().slice(0, 10);
reset();
inventory.push(makeOffer("off_early", "QR0009", `${DAY}T01:30`, "50.00"));
other = await disrupt();
assert.deepEqual(other.options.map((o) => o.offerId).sort(), ["off_a", "off_b"]);
// Only earlier flights that day: the next day is searched
inventory = [
  makeOffer("off_early", "QR0009", `${DAY}T01:30`, "50.00"),
  makeOffer("off_next", "QR0009", `${NEXT_DAY}T01:30`, "310.00"),
];
other = await disrupt();
assert.deepEqual(other.options.map((o) => o.offerId), ["off_next"]);
// Nothing later at all: no option rather than a wrong one
inventory = [makeOffer("off_early", "QR0009", `${DAY}T01:30`, "50.00")];
other = await disrupt(1, { language: "en" });
assert.equal(other.recoveryStatus, "escalation_required");
assert.match(other.aiAlert!, /email ahmmed\.dev@gmail\.com with your booking number OLDPNR/);

// No replacement flights: the traveler is still told
reset();
other = await disrupt(1, { simulateZeroAlternatives: true });
assert.equal(other.recoveryStatus, "escalation_required");
assert.equal(whatsappSent[0].text.body, other.aiAlert);

// The late flight was the only one that day: look at the next day
reset();
const nextDay = new Date(Date.parse(DAY) + 86_400_000).toISOString().slice(0, 10);
inventory = [inventory[0], makeOffer("off_next", "BA1516", `${nextDay}T05:25`, "210.00")];
other = await disrupt();
assert.deepEqual(other.options.map((o) => o.offerId), ["off_next"]);

// Emirates is never offered, even when it is the cheapest or the only one that day
reset();
inventory.push(makeOffer("off_ek", "EK0007", `${DAY}T06:00`, "100.00"));
other = await disrupt();
assert.deepEqual(other.options.map((o) => o.offerId).sort(), ["off_a", "off_b"]);
reset();
inventory = [
  makeOffer("off_ek", "EK0007", `${DAY}T06:00`, "100.00"),
  makeOffer("off_next", "BA1516", `${nextDay}T05:25`, "210.00"),
];
other = await disrupt();
assert.deepEqual(other.options.map((o) => o.offerId), ["off_next"]);

// Also not when the chosen offer expired and Agent 3 searches again
reset();
other = await disrupt();
inventory = [
  makeOffer("off_ek", "EK0007", `${DAY}T06:00`, "100.00"),
  makeOffer("off_c", "LH0633", `${DAY}T10:00`, "310.00"),
];
const afterExpiry = await confirmDisruptionRebooking({
  disruptionEventId: other.disruptionEventId,
  offerId: "off_a",
} as any);
assert.equal(created.length, 0);
assert.doesNotMatch(JSON.stringify(afterExpiry), /off_ek/);
assert.match(JSON.stringify(afterExpiry), /off_c/);

// Web chat: only airlines that can issue test tickets, and nothing is sent to WhatsApp
reset();
tables.orders[0].phone_number = `web:${"a1".repeat(16)}`;
other = await disrupt();
assert.deepEqual(other.options.map((o) => o.offerId), ["off_b"]);
assert.equal(other.whatsappAlert?.sent, true);
assert.equal(whatsappSent.length, 0);
assert.equal(tables.session_messages.length, 1);

// Minor delays stay silent
reset();
other = await disrupt(1, { status: "DELAYED", delayMinutes: 45 });
assert.equal(other.whatsappAlert, null);
assert.equal(whatsappSent.length, 0);

// No order and no phone number: nobody to message
other = await disrupt(1, { orderId: undefined, originIata: "DXB", destinationIata: "LHR" });
assert.equal(other.whatsappAlert?.sent, false);
assert.equal(whatsappSent.length, 0);

// A typed number is cleaned up before sending
await disrupt(1, { orderId: undefined, phoneNumber: "+971 50 000-0002" });
assert.equal(whatsappSent[0].to, "971500000002");

// WhatsApp refuses or never answers: the options are still ready and saved
for (const failure of [
  () => new Response("window closed", { status: 400 }),
  () => new Promise<Response>(() => {}),
]) {
  reset();
  onWhatsApp = failure;
  other = await disrupt();
  assert.equal(other.whatsappAlert?.sent, false);
  assert.ok(other.whatsappAlert?.reason);
  assert.equal(other.options.length, 2);
  assert.equal(tables.disruption_events[0].recovery_status, "options_presented");
}

// Two clicks at the same moment send one alert, with the table or with memory only
for (const missing of [false, true]) {
  reset();
  alertsTableMissing = missing;
  const both = await Promise.all([disrupt(), disrupt()]);
  assert.deepEqual(both.map((e) => e.whatsappAlert!.sent).sort(), [false, true]);
  assert.ok(both.some((e) => e.whatsappAlert!.repeat));
  assert.equal(whatsappSent.length, 1);
  assert.equal((await disrupt()).whatsappAlert?.repeat, true);
  assert.equal(whatsappSent.length, 1);
}
alertsTableMissing = false;

// Real news is still sent: another delay, options found after none, or after the time window
reset();
await disrupt(1, { status: "DELAYED", delayMinutes: 150 });
await disrupt(1, { status: "DELAYED", delayMinutes: 300 });
await disrupt(1, { simulateZeroAlternatives: true });
await disrupt();
assert.equal(whatsappSent.length, 4);
assert.equal((await disrupt()).whatsappAlert?.repeat, true);
for (const row of tables.disruption_alerts) {
  assert.match(row.id, /^([0-9a-f]{64}|pending:[0-9a-f]{64}:disr_[\w-]+)$/);
  row.sent_at = new Date(Date.now() - 11 * 60_000).toISOString();
}
const later = await Promise.all([disrupt(), disrupt()]);
assert.equal(later.filter((e) => e.whatsappAlert!.sent).length, 1);
assert.equal(whatsappSent.length, 5);

// A refused message can be tried again; one with no answer may have arrived, so it cannot
reset();
onWhatsApp = () => new Response("down", { status: 500 });
assert.equal((await disrupt()).whatsappAlert?.repeat, false);
onWhatsApp = () => new Promise<Response>(() => {});
assert.equal((await disrupt()).whatsappAlert?.repeat, false);
onWhatsApp = () => Response.json({ messages: [{ id: "wamid.2" }] });
assert.equal((await disrupt()).whatsappAlert?.repeat, true);

// A normal confirmation books once and updates the orders table
reset();
event = await disrupt();
let result = await confirm(event.disruptionEventId, "off_a");
assert.equal(result.code, "REBOOKED");
assert.equal(result.totalPaid, 307); // 300 for the ticket + our normal 7
assert.equal(created[0].passengers[0].given_name, "Test");
assert.equal(originalStatus(), "rebooked");
assert.equal(tables.orders.find((o) => o.booking_reference_pnr === "PNR1")?.status, "confirmed");
assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "ALREADY_REBOOKED");
assert.equal(created.length, 1);

// Our fee: the normal one without disruption care, none with it, and the traveler always sees it
for (const care of [undefined, "bought", "included"]) {
  reset();
  if (care) tables.orders[0].flight.disruptionCare = care;
  event = await disrupt(1, { language: "en" });
  const option = event.options.find((o) => o.offerId === "off_a")!;
  assert.equal(option.fareTotal, 300);
  assert.equal(option.serviceFee, care ? 0 : 7);
  assert.match(
    event.aiAlert!,
    care ? /300 USD \(no service fee, thanks to your disruption care\)/ : /307 USD \(includes our 7 USD service fee\)/
  );
  result = await confirm(event.disruptionEventId, "off_a");
  assert.equal(result.totalPaid, care ? 300 : 307);
  const { flight, total_paid } = tables.orders.find((o) => o.booking_reference_pnr === "PNR1")!;
  assert.equal(total_paid, care ? 300 : 307);
  assert.equal(flight.trueCost.baseFare, 300);
  assert.equal(flight.trueCost.conciergeFee, care ? 0 : 7);
  assert.equal(flight.trueCost.totalTrueCost, care ? 300 : 307);
  // Care was bought for the trip, so it stays with the new flight
  assert.equal(flight.disruptionCare, care ? "included" : undefined);
}

// Alerts sent before this fee existed keep the price that was shown
reset();
event = await disrupt();
for (const o of tables.disruption_events[0].ranked_options) { delete o.serviceFee; delete o.coveredByCare; }
assert.equal((await confirm(event.disruptionEventId, "off_a")).totalPaid, 300);

// A group pays the fee for each ticket
reset(2);
event = await disrupt(2);
assert.equal(event.options.find((o) => o.offerId === "off_a")!.serviceFee, 12);

// Two clicks at the same moment, then two events for the same booking
for (const sameEvent of [true, false]) {
  reset();
  const first = await disrupt();
  const second = sameEvent ? first : await disrupt();
  const results = await Promise.all([
    confirm(first.disruptionEventId, "off_a"),
    confirm(second.disruptionEventId, "off_a"),
  ]);
  assert.deepEqual(results.map((r) => r.code).sort(), ["ALREADY_REBOOKED", "REBOOKED"]);
  assert.equal(created.length, 1);
}

// Only offers that were shown can be booked
reset();
event = await disrupt();
assert.equal((await confirm(event.disruptionEventId, "off_cancelled")).code, "OFFER_NOT_PRESENTED");

// A new price on the live offer needs a second confirmation
inventory[1].total_amount = "320.00";
result = await confirm(event.disruptionEventId, "off_a");
assert.equal(result.code, "CONFIRMATION_REQUIRED");
assert.equal(result.updatedOptions?.[0].fareTotal, 320);
assert.equal(created.length, 0);
result = await confirm(event.disruptionEventId, "off_a");
assert.equal(result.code, "REBOOKED");
assert.equal(result.totalPaid, 328);

// A lower price for the same flight and rules is what the traveler agreed to, or better
for (const price of ["299.62", "300.00"]) {
  reset();
  event = await disrupt();
  livePrices = { off_a: price };
  result = await confirm(event.disruptionEventId, "off_a");
  assert.equal(result.code, "REBOOKED");
  assert.equal(created[0].total_amount, price);
}
// One cent more, or a lower price with other rules or times, is asked again
for (const change of [
  () => (livePrices = { off_a: "300.01" }),
  () => {
    livePrices = { off_a: "250.00" };
    (inventory[1].conditions as Row).change_before_departure = { allowed: true };
  },
  () => {
    livePrices = { off_a: "250.00" };
    inventory[1].slices[0].segments[0].departing_at = `${DAY}T07:50:00`;
  },
]) {
  reset();
  event = await disrupt();
  change();
  result = await confirm(event.disruptionEventId, "off_a");
  assert.equal(result.code, "CONFIRMATION_REQUIRED");
  assert.equal(created.length, 0);
}

// Expired, same flight and price: books it. New price: asks. Flight gone: shows new options
for (const [price, code] of [["300.00", "REBOOKED_AFTER_REFRESH"], ["333.00", "CONFIRMATION_REQUIRED"]]) {
  reset();
  event = await disrupt();
  inventory[1] = makeOffer("off_a2", "QR0001", `${DAY}T06:50`, price);
  result = await confirm(event.disruptionEventId, "off_a");
  assert.equal(result.code, code);
  assert.equal(created.length, code === "CONFIRMATION_REQUIRED" ? 0 : 1);
}
assert.equal((await confirm(event.disruptionEventId, "off_a2")).totalPaid, 341);

// The refreshed offer looks the same in the search, but its live price is higher
reset();
event = await disrupt();
inventory[1] = makeOffer("off_a2", "QR0001", `${DAY}T06:50`, "300.00");
livePrices = { off_a2: "310.00" };
result = await confirm(event.disruptionEventId, "off_a");
assert.equal(result.code, "CONFIRMATION_REQUIRED");
assert.equal(result.updatedOptions?.[0].fareTotal, 310);
assert.equal(created.length, 0);

reset();
event = await disrupt();
inventory[1] = makeOffer("off_other", "QR0007", `${DAY}T14:00`, "100.00");
result = await confirm(event.disruptionEventId, "off_a");
assert.equal(result.code, "CONFIRMATION_REQUIRED");
assert.ok(result.updatedOptions?.some((o) => o.offerId === "off_other"));
assert.ok(!result.updatedOptions?.some((o) => o.offerId === "off_cancelled"));
assert.equal(created.length, 0);

// An offer past its expiry time counts as expired even if Duffel still returns it
reset();
event = await disrupt();
inventory[1].expires_at = new Date(Date.now() - 1000).toISOString();
assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "CONFIRMATION_REQUIRED");
assert.equal(created.length, 0);

// Missing companion details are asked for, never invented
reset(2);
event = await disrupt(2);
result = await confirm(event.disruptionEventId, "off_a");
assert.equal(result.code, "PASSENGER_DETAILS_REQUIRED");
assert.ok(result.missingPassengerFields?.includes("Passenger 2: givenName"));
assert.equal(created.length, 0);
result = await confirm(event.disruptionEventId, "off_a", {
  passengers: [{}, { title: "mr", givenName: "Real", familyName: "Friend", dateOfBirth: "1991-01-01" }],
});
assert.equal(result.code, "REBOOKED");
assert.deepEqual(created[0].passengers.map((p: Row) => p.given_name), ["Test", "Real"]);

// Duffel rejects the order: the traveler can try again
reset();
event = await disrupt();
onCreate = () => {
  throw { meta: { status: 422 }, errors: [{ code: "invalid", message: "rejected" }] };
};
assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "DUFFEL_ORDER_FAILED");
assert.equal(originalStatus(), "confirmed");
onCreate = () => {};
assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "REBOOKED");

// Timeout or airline error with no trace of an order: blocked for a person to check
for (const failure of [
  new Error("timed out"),
  { meta: { status: 502 }, errors: [{ code: "airline_internal", message: "internal_error" }] },
]) {
  reset();
  event = await disrupt();
  onCreate = () => {
    throw failure;
  };
  assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "ORDER_STATUS_UNKNOWN");
  onCreate = () => {};
  assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "ALREADY_REBOOKED");
  assert.equal(created.length, 0);
}

// Slow airlines get 30 s, or less when the steps before the order were slow
assert.equal(getOrderTimeoutMs(1_500), 30_000);
assert.equal(getOrderTimeoutMs(11_500), 30_000);
assert.equal(getOrderTimeoutMs(23_500), 18_000);

// Timeout, but Duffel did create the order: it is found and used
reset();
event = await disrupt();
onCreate = (order) => {
  created.push(order);
  throw new Error("timed out");
};
result = await confirm(event.disruptionEventId, "off_a");
assert.equal(result.code, "REBOOKED");
assert.equal(result.newPnr, "PNR1");
assert.equal(created.length, 1);

// The live server only lets the team's key through; without a key Agent 3 stays off
const { createApp } = await import("./src/server.js");
const server = createApp().listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const call = async (path: string, key?: string, body?: Row) =>
  (
    await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(key ? { "x-disruption-key": key } : {}) },
      body: body && JSON.stringify(body),
    })
  ).status;
const endpoints: Array<[string, Row?]> = [
  ["/webhook/disruption", { orderId: "original", status: "CANCELLED" }],
  ["/api/trigger-disruption", { orderId: "original", status: "CANCELLED" }],
  ["/api/confirm-rebooking", { disruptionEventId: "x", offerId: "y" }],
  ["/api/disruptions"],
];

reset();
process.env.NODE_ENV = "production";
delete process.env.DISRUPTION_API_KEY;
for (const [path, body] of endpoints) assert.equal(await call(path, "x", body), 503, path);
process.env.DISRUPTION_API_KEY = "team-key";
for (const [path, body] of endpoints) {
  assert.equal(await call(path, undefined, body), 401, path);
  assert.equal(await call(path, "wrong", body), 401, path);
}
assert.equal(tables.disruption_events.length, 0, "Refused calls must do nothing");
const allowed = [];
for (const [path, body] of endpoints) allowed.push(await call(path, "team-key", body));
assert.deepEqual(allowed, [200, 200, 404, 200]);
assert.equal(tables.disruption_events.length, 2);
assert.equal(await call("/health"), 200);
assert.equal(await call("/simulator.html"), 200);

// ---- Rebooking in the chat ----
const { handleIncomingUserMessage } = await import("./src/services/conversationOrchestrator.js");
const { appendConversationTurn, loadStoredTurns, clearConversationHistory } = await import(
  "./src/services/sessionHistory.js"
);
const { upsertSession, getOrCreateSession } = await import("./src/config/supabase.js");
type AgentName = "search_agent" | "booking_agent" | "disruption_agent";

let refund: string | null = "205.00";
let refundCalls: string[] = [];
let onCancel: (step: string) => void = () => {};
duffel.orderCancellations = {
  create: async ({ order_id }: { order_id: string }) => {
    assert.equal(order_id, "ord_original");
    refundCalls.push("quote");
    onCancel("quote");
    return { data: { id: "ore_1", refund_amount: refund, refund_currency: "USD" } };
  },
  confirm: async (id: string) => {
    refundCalls.push("cancel");
    onCancel("cancel");
    return { data: { id, refund_amount: refund, refund_currency: "USD" } };
  },
};

const phone = profile.phoneNumber;
let agentCalls: string[] = [];
let duringSearch: (session: any) => Promise<void> = async () => {};
const say = (message: string) =>
  handleIncomingUserMessage(phone, message, {
    getOrCreateSession,
    upsertSession,
    loadHistory: async () => [],
    appendTurn: appendConversationTurn,
    clearHistory: clearConversationHistory,
    handleDisruptionReply,
    resumeNewAlert,
    runSearchAgent: async () => {
      agentCalls.push("search");
      await duringSearch(await getOrCreateSession(phone));
      return { reply: "SEARCH", session: await getOrCreateSession(phone), modelUsed: "fake" } as any;
    },
    runBookingAgent: async (session) => {
      agentCalls.push("booking");
      return { reply: "BOOKING", session, modelUsed: "fake" } as any;
    },
  });
const { handleDisruptionReply, resumeNewAlert, getReplyLanguage, pickOption } = await import(
  "./src/services/disruptionChat.js"
);
const sessionRow = () => tables.sessions.find((r) => r.phone_number === phone)!;

async function startChat(extra: Row = {}, session: Row = {}) {
  reset();
  refund = "205.00";
  refundCalls = [];
  onCancel = () => {};
  agentCalls = [];
  await clearConversationHistory(phone);
  if (Object.keys(session).length > 0) {
    await upsertSession({ ...(await getOrCreateSession(phone)), ...session } as any);
  }
  event = await disrupt(1, extra);
  assert.equal(event.whatsappAlert?.sent, true);
}
const numberOf = (offerId: string) => String(event.options.findIndex((o) => o.offerId === offerId) + 1);
const arabicNumber = (n: string) => (n === "1" ? "١" : "٢");

// Arabic: a number shows the details and the refund, and only the confirmation books and cancels
await startChat();
assert.equal(sessionRow().active_agent, "disruption_agent");
let turn = await say(arabicNumber(numberOf("off_a")));
assert.equal(turn.routedAgent, "disruption_agent");
assert.equal(created.length, 0);
assert.match(turn.reply, /QR 0001/);
assert.match(turn.reply, /نلغي تذكرتك القديمة ويرجع لك 205\.00 USD/);
assert.match(turn.reply, /تأكيد/);
assert.deepEqual(refundCalls, ["quote"]);
turn = await say("تأكيد");
assert.equal(created.length, 1);
assert.match(turn.reply, /PNR1/);
assert.match(turn.reply, /تم إلغاء التذكرة القديمة\. المبلغ المسترد: 205\.00 USD/);
assert.deepEqual(refundCalls, ["quote", "quote", "cancel"]);
assert.equal(originalStatus(), "cancelled");
assert.equal(sessionRow().active_agent, "search_agent");
assert.ok(!tables.disruption_alerts.some((r) => r.id.startsWith("pending:")));

// "Confirm" before choosing, or a second time, books nothing more
await startChat({ language: "en" });
turn = await say("confirm");
assert.match(turn.reply, /Reply \*1\* or \*2\*/);
assert.equal(created.length, 0);
await say(numberOf("off_a"));
await say("CONFIRM");
await say("CONFIRM");
assert.equal(created.length, 1);

// The old ticket is kept unless the traveler agreed to a refund above zero
for (const [change, text] of [
  [() => (refund = "0.00"), /would refund 0/],
  [() => (refund = null), /would refund 0/],
  [() => (onCancel = () => { throw new Error("not eligible"); }), /couldn't check its refund/],
  [
    () => (tables.orders[0].flight.returnFlight = { flightNumber: "BA 1517" }),
    /includes your return flight/,
  ],
  [() => (tables.orders[0].phone_number = "whatsapp:+971500000009"), /couldn't check its refund/],
] as Array<[() => unknown, RegExp]>) {
  await startChat({ language: "en" });
  change();
  turn = await say(numberOf("off_a"));
  assert.match(turn.reply, text);
  turn = await say("yes");
  assert.equal(created.length, 1);
  assert.ok(!refundCalls.includes("cancel"));
  assert.match(turn.reply, /PNR1/);
  assert.doesNotMatch(turn.reply, /Old ticket cancelled/);
}

// The refund drops after the traveler agreed, or the cancellation fails: new ticket kept, traveler told
for (const change of [
  () => (refund = "50.00"),
  () => (onCancel = (step) => { if (step === "cancel") throw new Error("timed out"); }),
]) {
  await startChat({ language: "en" });
  await say(numberOf("off_a"));
  change();
  turn = await say("confirm");
  assert.equal(created.length, 1);
  assert.match(turn.reply, /PNR1[\s\S]*couldn't confirm that your old ticket was cancelled[\s\S]*cancel my booking OLDPNR/);
  assert.equal(originalStatus(), "rebooked");
}

// The new ticket took so long that Vercel would stop the cancellation: the traveler still gets
// the new booking number and hears that the old ticket is not cancelled
await startChat({ language: "en" });
await say(numberOf("off_a"));
refundCalls = [];
const realNow = Date.now;
onCreate = () => { Date.now = () => realNow() + 47_000; };
turn = await say("confirm").finally(() => { Date.now = realNow; });
onCreate = () => {};
assert.equal(created.length, 1);
assert.deepEqual(refundCalls, []);
assert.match(turn.reply, /PNR1[\s\S]*couldn't confirm that your old ticket was cancelled/);
assert.equal(originalStatus(), "rebooked");

// Duffel refuses the new ticket: the old one is not touched, and the traveler can try again
await startChat({ language: "en" });
await say(numberOf("off_a"));
onCreate = () => { throw { meta: { status: 422 }, errors: [{ code: "invalid", message: "rejected" }] }; };
turn = await say("confirm");
assert.match(turn.reply, /nothing was booked/);
assert.ok(!refundCalls.includes("cancel"));
onCreate = () => {};
await say("confirm");
assert.equal(created.length, 1);

// The simulator knows no booking ID: the booking is found by phone, flight and date
const fromSimulator = {
  orderId: undefined,
  phoneNumber: "+971 50 000-0001",
  flightNumber: "ba1516",
  originIata: "DXB",
  destinationIata: "LHR",
  departureDate: DAY,
};
await startChat({ ...fromSimulator, language: "en" });
assert.equal(tables.disruption_events[0].order_id, "original");
turn = await say(numberOf("off_a"));
assert.match(turn.reply, /cancel your old ticket and you get 205\.00 USD back/);
turn = await say("confirm");
assert.equal(created.length, 1);
assert.match(turn.reply, /Old ticket cancelled\. Refund: 205\.00 USD/);
assert.equal(originalStatus(), "cancelled");

// Not linked unless exactly one booking of this traveler fits
for (const change of [
  () => tables.orders.push({ ...tables.orders[0], id: "second" }),
  () => (tables.orders[0].status = "cancelled"),
  () => (tables.orders[0].phone_number = "whatsapp:+971500000009"),
  () => (tables.orders[0].flight.flightNumber = "BA 1517"),
  () => (tables.orders[0].flight.departureTime = "2099-01-01T05:25:00"),
]) {
  reset();
  change();
  other = await disrupt(1, { ...fromSimulator, language: "en" });
  assert.equal(tables.disruption_events[0].order_id ?? null, null, String(change));
  assert.equal(other.options.length, 2);
}

// Changed rules and price are both shown in Arabic, then confirmed again
await startChat();
await say(numberOf("off_a"));
inventory[1].total_amount = "315.00";
inventory[1].conditions = {
  refund_before_departure: { allowed: true },
  change_before_departure: { allowed: true, penalty_amount: "40.00", penalty_currency: "USD" },
} as any;
turn = await say("نعم");
assert.equal(created.length, 0);
assert.match(turn.reply, /السعر الإجمالي: كان 307 USD، والآن \*323 USD\*/);
assert.match(turn.reply, /كانت غير قابلة للتعديل، غير قابلة للاسترداد/);
assert.match(turn.reply, /والآن \*قابلة للتعديل برسوم 40 USD، قابلة للاسترداد\*/);
turn = await say("نعم");
assert.equal(created.length, 1);
assert.match(turn.reply, /323 USD/);

// Only the rules change
await startChat({ language: "en" });
await say(numberOf("off_a"));
inventory[1].conditions = { refund_before_departure: { allowed: true }, change_before_departure: null } as any;
turn = await say("ok");
assert.equal(created.length, 0);
assert.match(turn.reply, /Rules: was Non-changeable fare, non-refundable, now \*Non-changeable fare, refundable\*/);
assert.doesNotMatch(turn.reply, /Total price: was/);

// Duffel writes the same fee as "100" in a search and "100.00" on the live offer: not a change
await startChat({ language: "en" });
inventory[1].conditions = { refund_before_departure: null, change_before_departure: { allowed: true, penalty_amount: "100", penalty_currency: "USD" } } as any;
tables.disruption_alerts.splice(0);
event = await disrupt(1, { language: "en" });
await say(numberOf("off_a"));
inventory[1].conditions = { refund_before_departure: null, change_before_departure: { allowed: true, penalty_amount: "100.00", penalty_currency: "USD" } } as any;
await say("yes");
assert.equal(created.length, 1);

// The chosen flight sells out: a "yes" cannot book a flight the traveler has not reviewed
await startChat({ language: "en" });
await say(numberOf("off_a"));
inventory[1] = makeOffer("off_other", "QR0007", `${DAY}T14:00`, "100.00");
turn = await say("yes");
assert.match(turn.reply, /QR 0001 is no longer available[\s\S]*Test Air/);
await say("yes");
assert.equal(created.length, 0);

// Any other message reaches Agent 1 or 2, with one reminder, and "replacements" returns to the options
await startChat({ language: "en" });
await say(numberOf("off_a"));
turn = await say("What is the weather like in London?");
assert.equal(turn.routedAgent, "search_agent");
assert.match(turn.reply, /SEARCH\n\n.*Reply \*replacements\*/);
assert.match((await say("yes")).reply, /SEARCH$/);
assert.equal(created.length, 0, "A yes to another agent must not book the replacement");
turn = await say("show my replacements");
assert.match(turn.reply, /\*1\.\*[\s\S]*\*2\.\*/);
assert.match((await say("yes")).reply, /Reply \*1\* or \*2\*/);
assert.equal(created.length, 0, "A new list needs a new choice");
await say("option " + numberOf("off_a"));
await say("yes");
assert.equal(created.length, 1);

// Shahd's booking tools stay reachable during an alert
await startChat({ language: "en" });
assert.equal((await say("cancel my booking")).routedAgent, "booking_agent");
assert.equal((await say("show my bookings")).routedAgent, "booking_agent");

// An open payment link survives the alert, and the traveler goes back to it
await startChat({ language: "en" }, { activeAgent: "booking_agent", activeCheckoutSessionId: "chk_1" });
assert.equal(sessionRow().active_checkout_session_id, "chk_1");
turn = await say("cancel");
assert.match(turn.reply, /Nothing was booked/);
assert.equal(sessionRow().active_agent, "booking_agent");
assert.equal(sessionRow().active_checkout_session_id, "chk_1");
assert.equal((await say("is my link still valid?")).reply, "BOOKING");
await say("replacements");
await say(numberOf("off_a"));
await say("confirm");
assert.equal(created.length, 1);
assert.equal(sessionRow().active_agent, "booking_agent");
assert.equal(sessionRow().active_checkout_session_id, "chk_1");

// Without a link yet, the traveler still returns to the agent they were talking to
reset();
await clearConversationHistory(phone);
await appendConversationTurn(phone, "assistant", "booking_agent" as AgentName, "What is your date of birth?");
event = await disrupt(1, { language: "en" });
assert.equal((await loadStoredTurns(phone)).at(-1)?.agent, "disruption_agent");
assert.equal((await say("3 February 1990")).routedAgent, "booking_agent");

// The alert arrives while Agent 1 is still answering, and Agent 1 then saves its older session
for (const [flights, activeAgent, note] of [
  [[], "disruption_agent", /SEARCH$/],
  // The traveler now sees a new flight list, so "1" belongs to that list
  [[{ flightNumber: "QR 1", offerId: "off_1" }], "search_agent", /SEARCH\n\n.*Reply \*replacements\*/],
] as Array<[Row[], string, RegExp]>) {
  reset();
  agentCalls = [];
  await clearConversationHistory(phone);
  duringSearch = async (session) => {
    event = await disrupt(1, { language: "en" });
    await upsertSession({ ...session, lastRankedFlights: flights } as any);
  };
  turn = await say("Hi");
  duringSearch = async () => {};
  assert.equal(sessionRow().active_agent, activeAgent);
  assert.match(turn.reply, note);
}
turn = await say("replacements");
assert.equal(turn.routedAgent, "disruption_agent");

// WhatsApp refuses the alert: numbers keep their normal meaning
reset();
await clearConversationHistory(phone);
onWhatsApp = () => new Response("window closed", { status: 400 });
await disrupt();
assert.equal(sessionRow().active_agent, "search_agent");
assert.ok(!tables.disruption_alerts.some((r) => r.id.startsWith("pending:")));

// The alert promises a reply only when one would work
reset();
alertsTableMissing = true;
await disrupt(1, { language: "en" });
assert.match(whatsappSent[0].text.body, /To choose a flight, email ahmmed\.dev@gmail\.com/);
assert.doesNotMatch(whatsappSent[0].text.body, /Reply/);
alertsTableMissing = false;

// Unanswered details are named in the traveler's language
reset(2);
await clearConversationHistory(phone);
event = await disrupt(2);
await say("1");
turn = await say("تأكيد");
assert.match(turn.reply, /المسافر 2: الاسم الأول/);
assert.equal(created.length, 0);

// Language and choices
assert.equal(getReplyLanguage("1", "مرحباً"), "ar");
assert.equal(getReplyLanguage("١", "Hi"), "en");
assert.equal(getReplyLanguage("CONFIRM", "مرحباً"), "en");
const two = event.options;
for (const text of ["1", "option 1", "the first one", "خيار 1", "الخيار الأول"]) {
  assert.equal(pickOption(two, text), two[0], text);
}
assert.equal(pickOption(two, "الخيار الثاني"), two[1]);
assert.equal(pickOption(two, "qr0001")?.flightNumber, "QR 0001");
for (const text of ["10", "option 12", "option 1 or option 2", "1 bag please", "خيار 12"]) {
  assert.equal(pickOption(two, text), null, text);
}

console.log("All Agent 3 disruption tests passed.");
process.exit(0);
