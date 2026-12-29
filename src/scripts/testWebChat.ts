// src/scripts/testWebChat.ts
// Offline tests for the web chat page. The agents and the database are faked.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { normalizeWhatsAppNumber, toE164PhoneNumber } from "../config/twilio.js";
import {
  createWebChatId,
  isWebChatEnabled,
  isWebChatId,
  keepBookableOffers,
} from "../config/webChat.js";
import { sendWhatsAppNotification } from "../config/whatsapp.js";
import type { ChatRouteDeps } from "../routes/chatRoutes.js";
import { createApp } from "../server.js";
import { GeminiLimitError } from "../services/geminiFallback.js";
import type { WebChatMessage } from "../services/webChatStore.js";
import type { BookedOrder } from "../types.js";

async function testIdentity() {
  const id = createWebChatId();
  assert.ok(isWebChatId(id));
  assert.notEqual(id, createWebChatId());
  for (const other of ["whatsapp:+971500000001", "web:123", `${id}0`, `x${id}`, `${id}\n`]) {
    assert.equal(isWebChatId(other), false, other);
  }
  assert.equal(normalizeWhatsAppNumber(id), id);
  assert.equal(toE164PhoneNumber(id), "+971500000000");

  // The digits of a chat ID must never be used as someone's phone number
  process.env.WHATSAPP_PROVIDER = "meta";
  process.env.META_WHATSAPP_ACCESS_TOKEN = "fake";
  process.env.META_WHATSAPP_PHONE_NUMBER_ID = "123";
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ messages: [{ id: "wamid.1" }] });
  };
  try {
    assert.equal((await sendWhatsAppNotification(id, "hello")).sent, true);
    assert.equal(calls, 0, "A web chat message was sent to WhatsApp");
    await sendWhatsAppNotification("whatsapp:+971500000001", "hello");
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
  }

  process.env.DUFFEL_ACCESS_TOKEN = "duffel_live_x";
  assert.equal(isWebChatEnabled(), false, "Real bookings need a real phone number");
  process.env.DUFFEL_ACCESS_TOKEN = "duffel_test_x";
  assert.equal(isWebChatEnabled(), true);
  console.log("  [PASS] Chat IDs are never used as phone numbers.");
}

function testAirlines() {
  const offers = ["EK", "BA", "ZZ", null, "QR", "LH"].map((iata_code) => ({ owner: { iata_code } }));
  const codes = (phone: string | null) =>
    keepBookableOffers(phone, offers).map((offer) => offer.owner.iata_code);
  assert.deepEqual(codes(createWebChatId()), ["BA", "ZZ", "LH"]);
  for (const phone of ["whatsapp:+971500000001", "", null]) {
    assert.equal(codes(phone).length, offers.length, "WhatsApp travelers see every airline");
  }
  console.log("  [PASS] Web chats only see airlines that can issue test tickets.");
}

async function testRoutes() {
  const chats = new Map<string, WebChatMessage[]>();
  const orders = new Map<string, BookedOrder[]>();
  const delayed: string[] = [];
  let lastId = 0;
  let enabled = true;
  let allowed = true;
  let reminder = "";
  let broken: Error | null = null;
  let delaySent = true;
  const add = (chatId: string, from: "you" | "najm", text: string) => {
    chats.set(chatId, [...(chats.get(chatId) ?? []), { id: ++lastId, from, text }]);
  };
  const deps: ChatRouteDeps = {
    isEnabled: () => enabled,
    allowMessage: async () => allowed,
    handleMessage: async (chatId, text) => {
      if (broken) throw broken;
      add(chatId, "you", text);
      add(chatId, "najm", `Answer to ${text}`);
      return { reply: `Answer to ${text}${reminder}` };
    },
    loadMessages: async (chatId, afterId) =>
      (chats.get(chatId) ?? []).filter((m) => m.id > afterId).map((m) => ({ ...m })),
    getOrders: async (chatId) => orders.get(chatId) ?? [],
    delayFlight: async (chatId, orderId) => {
      if (delaySent) add(chatId, "najm", "Your flight is late");
      delayed.push(orderId);
      return delaySent;
    },
    deleteChat: async (chatId) => void chats.delete(chatId),
  };
  const server = createApp({ chatDeps: deps }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, body?: unknown, cookie = "") => {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { res, json: (await res.json()) as any, set: res.headers.get("set-cookie") ?? "" };
  };

  try {
    for (const path of ["/", "/chat"]) {
      const page = await fetch(base + path);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<title>Chat \| Najm/);
    }

    // Reading creates nothing; the first message starts a chat
    let answer = await call("/api/chat");
    assert.deepEqual(answer.json, { messages: [], canDelayFlight: false });
    assert.equal(answer.set, "");
    assert.equal(answer.res.headers.get("cache-control"), "no-store");

    answer = await call("/api/chat", { text: " Hi \0", after: 0 });
    assert.deepEqual(answer.json.messages.map((m: WebChatMessage) => m.text), ["Answer to Hi"]);
    assert.match(answer.set, /najm_chat=[0-9a-f]{32};/);
    assert.match(answer.set, /HttpOnly/i);
    assert.match(answer.set, /SameSite=Lax/i);
    const cookie = answer.set.split(";")[0];
    const chatId = `web:${cookie.split("=")[1]}`;
    assert.ok(!JSON.stringify(answer.json).includes(chatId.slice(4)), "The chat ID is a secret");

    // The same cookie continues the chat, and nobody else can see it
    const after = answer.json.messages[0].id;
    answer = await call("/api/chat", { text: "Two", after }, `other=1; ${cookie}`);
    assert.deepEqual(answer.json.messages.map((m: WebChatMessage) => m.text), ["Answer to Two"]);
    assert.equal(chats.size, 1);
    assert.equal((await call("/api/chat", undefined, cookie)).json.messages.length, 4);
    for (const wrong of ["", "najm_chat=123", `najm_chat=${"0".repeat(32)}`, "najm_chat=%"]) {
      assert.equal((await call("/api/chat", undefined, wrong)).json.messages.length, 0, wrong);
    }

    // A reminder that is not saved is still shown, and only once
    reminder = "\n\nReply replacements";
    answer = await call("/api/chat", { text: "Three", after: lastId }, cookie);
    assert.deepEqual(answer.json.messages.map((m: WebChatMessage) => m.text), [
      "Answer to Three\n\nReply replacements",
    ]);
    reminder = "";

    // Bad, too many, and failed messages
    for (const text of ["", "   ", "x".repeat(501), 5, null, undefined]) {
      assert.equal((await call("/api/chat", { text }, cookie)).res.status, 400);
    }
    allowed = false;
    assert.equal((await call("/api/chat", { text: "Hi" }, cookie)).res.status, 429);
    assert.equal(chats.get(chatId)?.length, 6);
    allowed = true;
    broken = new Error("secret database detail");
    answer = await call("/api/chat", { text: "Hi" }, cookie);
    assert.equal(answer.res.status, 500);
    assert.deepEqual(answer.json, { error: "failed" });
    for (const [daily, error] of [[false, "busy"], [true, "daily_limit"]] as const) {
      broken = new GeminiLimitError(daily, null);
      answer = await call("/api/chat", { text: "Hi" }, cookie);
      assert.deepEqual([answer.res.status, answer.json], [503, { error }]);
    }
    broken = null;

    // Only an upcoming, confirmed booking of this chat can be delayed
    const order = (id: string, status: string, year: number) =>
      ({ id, status, flight: { departureTime: `${year}-05-01T10:00:00` } }) as BookedOrder;
    assert.equal((await call("/api/chat/delay", {}, cookie)).res.status, 404);
    orders.set(chatId, [order("cancelled", "cancelled", 2999), order("past", "confirmed", 2020)]);
    assert.equal((await call("/api/chat/delay", {}, cookie)).res.status, 404);
    orders.get(chatId)!.push(order("next", "confirmed", 2999));
    assert.equal((await call("/api/chat", undefined, cookie)).json.canDelayFlight, true);
    assert.equal((await call("/api/chat/delay", {})).res.status, 404, "Another visitor");
    answer = await call("/api/chat/delay", { after: lastId }, cookie);
    assert.deepEqual(answer.json.messages.map((m: WebChatMessage) => m.text), ["Your flight is late"]);
    assert.deepEqual(delayed, ["next"]);
    delaySent = false;
    assert.equal((await call("/api/chat/delay", {}, cookie)).res.status, 409);

    // Delete, and the off switch
    answer = await call("/api/chat/delete", {}, cookie);
    assert.match(answer.set, /najm_chat=;/);
    assert.equal(chats.size, 0);
    enabled = false;
    assert.equal((await call("/api/chat", { text: "Hi" }, cookie)).res.status, 503);
    assert.equal(chats.size, 0);
  } finally {
    server.close();
  }
  console.log("  [PASS] Web chat routes: own chat only, limits, demo delay, delete.");
}

async function main() {
  await testIdentity();
  testAirlines();
  await testRoutes();
  console.log("All web chat tests passed.");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
