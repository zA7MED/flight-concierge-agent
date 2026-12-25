// src/services/replyCheck.ts
import type { RankedFlight, SupportedLanguage } from "../types.js";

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

/**
 * Writes the options, or the selected flight, directly from flight data without the model.
 */
export function formatFlightSummary(
  flights: RankedFlight[],
  language: SupportedLanguage,
  isSelected: boolean
): string {
  const ar = language === "ar";
  const blocks = flights.map((flight) => {
    const { trueCost } = flight;
    const legs = getLegs(flight).map(
      (leg) =>
        `• ${leg.flightNumber} ${leg.originIata} - ${leg.destinationIata} | ${leg.departureTime.slice(0, 16).replace("T", " ")} - ${leg.arrivalTime.slice(0, 16).replace("T", " ")}`
    );
    const estimate = trueCost.bagFeeEstimated ? (ar ? " (تقديري)" : " (estimate)") : "";
    return [
      `*${ar ? "الخيار" : "Option"} ${flight.rank}* - ${flight.airlineName}`,
      ...legs,
      `• ${ar ? "الإجمالي" : "Total"}: *${trueCost.totalTrueCost} ${trueCost.currency}*${estimate}`,
    ].join("\n");
  });
  const nextStep = isSelected
    ? ar ? "الخطوة التالية: مراجعة الحجز وتأكيده." : "Next step: review and confirm the booking."
    : ar ? "للمتابعة، أرسل 1 أو 2." : "Reply 1 or 2 to continue.";
  return [...blocks, nextStep].join("\n\n");
}
