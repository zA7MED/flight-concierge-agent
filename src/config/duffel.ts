// src/config/duffel.ts
import { Duffel } from "@duffel/api";
import type { SeatMap } from "@duffel/api/types";
import type { SearchCriteria } from "../types.js";

let duffelInstance: Duffel | null = null;

/**
 * Returns a singleton Duffel Sandbox client configured via DUFFEL_ACCESS_TOKEN.
 */
export function getDuffelClient(): Duffel {
  if (duffelInstance) {
    return duffelInstance;
  }

  const token = process.env.DUFFEL_ACCESS_TOKEN?.trim();
  if (!token || token === "duffel_test_replace_me") {
    throw new Error(
      "Missing DUFFEL_ACCESS_TOKEN in environment. Set a valid Duffel Sandbox token (duffel_test_...) in .env."
    );
  }

  if (!token.startsWith("duffel_test_")) {
    throw new Error(
      "Safety check failed: Round 1 requires a Duffel Sandbox token starting with 'duffel_test_'."
    );
  }

  duffelInstance = new Duffel({ token });
  return duffelInstance;
}

/**
 * Reads the HTTP status and a readable message from a Duffel SDK error, whose own
 * `message` is always empty. Status is null for network failures.
 */
export function getDuffelErrorInfo(err: unknown): {
  status: number | null;
  message: string;
} {
  const { meta, errors } = (err ?? {}) as {
    meta?: { status?: number };
    errors?: Array<{ title?: string; message?: string }>;
  };
  const detail = errors?.map((e) => e.message ?? e.title).filter(Boolean).join("; ");
  return {
    status: meta?.status ?? null,
    message: detail || (err instanceof Error ? err.message : String(err)) || "unknown error",
  };
}

const READ_RETRY_DELAYS_MS = [500, 1_500];

/**
 * Retries a Duffel call after network failures and server errors. Only for calls that are
 * safe to repeat: never wrap order creation in this, or a trip could be booked twice.
 */
async function retryRead<T>(label: string, call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const { status, message } = getDuffelErrorInfo(err);
      const isTemporary = status === null || status >= 500;
      if (!isTemporary || attempt >= READ_RETRY_DELAYS_MS.length) throw err;
      console.warn(`[Duffel] ${label} failed (${message}); retrying.`);
      await new Promise((resolve) => setTimeout(resolve, READ_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/**
 * Queries Duffel POST /air/offer_requests for live Sandbox flight offers.
 */
export async function searchRawDuffelOffers(criteria: SearchCriteria) {
  const duffel = getDuffelClient();

  const slices: Array<{
    origin: string;
    destination: string;
    departure_date: string;
    arrival_time: null;
    departure_time: null;
  }> = [
    {
      origin: criteria.originIata.toUpperCase(),
      destination: criteria.destinationIata.toUpperCase(),
      departure_date: criteria.departureDate,
      arrival_time: null,
      departure_time: null,
    },
  ];

  if (criteria.returnDate) {
    slices.push({
      origin: criteria.destinationIata.toUpperCase(),
      destination: criteria.originIata.toUpperCase(),
      departure_date: criteria.returnDate,
      arrival_time: null,
      departure_time: null,
    });
  }

  const response = await retryRead("Flight search", () =>
    duffel.offerRequests.create({
      slices,
      passengers: [{ type: "adult" }],
      cabin_class: criteria.cabinClass,
      return_offers: true,
      ...(criteria.nonStopOnly ? { max_connections: 0 } : {}),
    })
  );

  return response.data;
}

/**
 * Reads the seat maps of an offer. Empty when the airline does not sell seats through Duffel.
 */
export async function getDuffelSeatMaps(offerId: string, timeoutMs: number): Promise<SeatMap[]> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Seat maps did not arrive in time")), timeoutMs);
  });
  try {
    const response = await Promise.race([getDuffelClient().seatMaps.get({ offer_id: offerId }), timeout]);
    return response.data;
  } catch (err) {
    const codes = (err as { errors?: Array<{ code?: string }> })?.errors?.map(({ code }) => code);
    if (codes?.includes("seat_map_unavailable")) return [];
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches an individual Duffel offer by ID (used to check expiration / baggage services).
 */
export async function getDuffelOfferById(offerId: string) {
  const duffel = getDuffelClient();
  const response = await retryRead("Offer lookup", () =>
    duffel.offers.get(offerId, { return_available_services: true })
  );
  return response.data;
}
