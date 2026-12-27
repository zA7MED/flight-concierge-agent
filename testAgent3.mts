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
};
let alertsTableMissing = false;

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
    const filters = [...url.searchParams].filter(([, value]) => /^(eq|lt)\./.test(value));
    const matches = table.filter((row) =>
      filters.every(([column, value]) =>
        value.startsWith("lt.")
          ? String(row[column]) < value.slice(3)
          : String(row[column]) === value.slice(3)
      )
    );
    let rows = matches;
    if (req.method === "PATCH") {
      matches.forEach((row) => Object.assign(row, JSON.parse(body)));
    } else if (req.method === "DELETE") {
      matches.forEach((row) => table.splice(table.indexOf(row), 1));
    } else if (req.method === "POST") {
      rows = [JSON.parse(body)].flat();
      const isUpsert = String(req.headers.prefer ?? "").includes("merge-duplicates");
      if (!isUpsert && rows.some((row) => table.some((r) => r.id === row.id))) {
        return reply(409, { code: "23505", message: "duplicate key" });
      }
      for (const row of rows) {
        const existing = table.find((r) => r.id === row.id);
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
const { runDisruptionAgent, confirmDisruptionRebooking } = await import("./src/agents/disruptionAgent.js");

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
duffel.offerRequests.create = async () => ({ data: { id: "orq_1", offers: inventory } });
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
    makeOffer("off_a", "EK0001", `${DAY}T00:50`, "300.00", 1, pax),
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
assert.ok(event.aiAlert!.includes(`${DAY} 00:50`) && !event.aiAlert!.includes("UTC"));

// The alert reaches the traveler on WhatsApp once, without booking or asking for a reply
assert.deepEqual(event.whatsappAlert, { sent: true, repeat: false, reason: null });
assert.equal(whatsappSent.length, 1);
assert.equal(whatsappSent[0].to, "971500000001");
assert.equal(whatsappSent[0].text.body, event.aiAlert);
assert.match(event.aiAlert!, /لم يتم حجز/);
assert.equal(created.length, 0);
assert.ok(tables.disruption_events[0].logs.some((l: string) => l.includes("Alert sent")));

reset();
let other = await disrupt(1, { language: "en" });
assert.match(other.aiAlert!, /Nothing has been booked/);
assert.match(other.aiAlert!, /LH 0631.*without enough checked bags/);
assert.doesNotMatch(other.aiAlert!, /tap|reply|^\d\./im);

// No replacement flights: the traveler is still told
reset();
other = await disrupt(1, { simulateZeroAlternatives: true });
assert.equal(other.recoveryStatus, "escalation_required");
assert.equal(whatsappSent[0].text.body, other.aiAlert);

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
  assert.match(row.id, /^[0-9a-f]{64}$/);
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
assert.equal(result.totalPaid, 300);
assert.equal(created[0].passengers[0].given_name, "Test");
assert.equal(originalStatus(), "rebooked");
assert.equal(tables.orders.find((o) => o.booking_reference_pnr === "PNR1")?.status, "confirmed");
assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "ALREADY_REBOOKED");
assert.equal(created.length, 1);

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
assert.equal(result.totalPaid, 320);

// Expired, same flight and price: books it. New price: asks. Flight gone: shows new options
for (const [price, code] of [["300.00", "REBOOKED_AFTER_REFRESH"], ["333.00", "CONFIRMATION_REQUIRED"]]) {
  reset();
  event = await disrupt();
  inventory[1] = makeOffer("off_a2", "EK0001", `${DAY}T00:50`, price);
  result = await confirm(event.disruptionEventId, "off_a");
  assert.equal(result.code, code);
  assert.equal(created.length, code === "CONFIRMATION_REQUIRED" ? 0 : 1);
}
assert.equal((await confirm(event.disruptionEventId, "off_a2")).totalPaid, 333);

// The refreshed offer looks the same in the search, but its live price is higher
reset();
event = await disrupt();
inventory[1] = makeOffer("off_a2", "EK0001", `${DAY}T00:50`, "300.00");
livePrices = { off_a2: "310.00" };
result = await confirm(event.disruptionEventId, "off_a");
assert.equal(result.code, "CONFIRMATION_REQUIRED");
assert.equal(result.updatedOptions?.[0].fareTotal, 310);
assert.equal(created.length, 0);

reset();
event = await disrupt();
inventory[1] = makeOffer("off_other", "EK0007", `${DAY}T14:00`, "100.00");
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

// Timeout with no trace of an order: blocked for a person to check
reset();
event = await disrupt();
onCreate = () => {
  throw new Error("timed out");
};
assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "ORDER_STATUS_UNKNOWN");
onCreate = () => {};
assert.equal((await confirm(event.disruptionEventId, "off_a")).code, "ALREADY_REBOOKED");
assert.equal(created.length, 0);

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

console.log("All Agent 3 disruption tests passed.");
process.exit(0);
