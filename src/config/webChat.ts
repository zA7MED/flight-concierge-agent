// src/config/webChat.ts
// Travelers on the web chat page have no phone number. A random secret ID takes its place
// everywhere a phone number is used, e.g. "web:3f9a...".
import crypto from "node:crypto";

const WEB_CHAT_ID = /^web:[0-9a-f]{32}$/;

// Most airlines cannot issue tickets in Duffel's test mode, so a judge who picks one gets an
// error. These issued every test ticket on 29 December 2026: British Airways, Iberia,
// Lufthansa, Air India and Duffel's own test airline.
const WEB_CHAT_AIRLINES = new Set(["BA", "IB", "LH", "AI", "ZZ"]);

export function createWebChatId(): string {
  return `web:${crypto.randomBytes(16).toString("hex")}`;
}

export function isWebChatId(value: string): boolean {
  return WEB_CHAT_ID.test(value);
}

/** Keeps only the flights a web chat can really book. WhatsApp travelers see every airline. */
export function keepBookableOffers<T extends { owner: { iata_code: string | null } }>(
  phoneNumber: string | null | undefined,
  offers: T[]
): T[] {
  if (!phoneNumber || !isWebChatId(phoneNumber)) return offers;
  return offers.filter((offer) => WEB_CHAT_AIRLINES.has(offer.owner.iata_code ?? ""));
}

/** The web chat books without a real phone number, so it only runs with Duffel's test key. */
export function isWebChatEnabled(): boolean {
  return process.env.DUFFEL_ACCESS_TOKEN?.trim().startsWith("duffel_test_") ?? false;
}
