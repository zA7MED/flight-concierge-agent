// src/services/replyCheck.ts
import type { RankedFlight } from "../types.js";

/**
 * Converts Arabic digits and separators to plain ones, e.g. "١٬٢٣٤٫٥" -> "1234.5".
 */
export function toPlainNumbers(text: string): string {
  return text
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/٫/g, ".")
    .replace(/(\d)[,٬](?=\d{3})/g, "$1");
}

function findTimes(text: string): string[] {
  return [
    ...toPlainNumbers(text).matchAll(/(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?!\d)/g),
  ].map(([, hour, minute]) => `${Number(hour)}:${minute}`);
}

/**
 * Finds a link the model made up. Real payment links end in a 32-character code and come from
 * a tool, so every link in a reply must already be in `known` (earlier chat and tool results).
 */
export function hasInventedLink(reply: string, known: string): boolean {
  const links = reply.match(/https?:\/\/[^\s)*\]]+|\S*\/checkout\/[^\s)*\]]*/g) ?? [];
  return links.some((link) => {
    const url = link.replace(/[.,،؛;:!?]+$/, "");
    const code = url.split("/checkout/")[1];
    return !known.includes(url) || (code !== undefined && !/^[\w-]{32}$/.test(code));
  });
}

function getLegs(flight: RankedFlight) {
  return flight.returnFlight ? [flight, flight.returnFlight] : [flight];
}

/**
 * Finds clock times in a reply that match no shown flight, in 24h or 12h form. Flight
 * durations and times the traveler mentioned are allowed.
 */
export function findWrongTimes(
  reply: string,
  flights: RankedFlight[],
  userMessages: string[]
): string[] {
  const allowed = new Set(userMessages.flatMap(findTimes));
  for (const leg of flights.flatMap(getLegs)) {
    for (const iso of [leg.departureTime, leg.arrivalTime]) {
      const hour = Number(iso.slice(11, 13));
      const minute = iso.slice(14, 16);
      allowed.add(`${hour}:${minute}`).add(`${hour % 12 || 12}:${minute}`);
    }
    const minutes = String(leg.durationMinutes % 60).padStart(2, "0");
    allowed.add(`${Math.floor(leg.durationMinutes / 60)}:${minutes}`);
  }
  return findTimes(reply).filter((time) => !allowed.has(time));
}
