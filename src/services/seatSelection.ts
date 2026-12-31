// src/services/seatSelection.ts
// Turns Duffel seat maps into what the checkout page draws, and checks the picked seats again
// before an order is made.
import type { SeatMap } from "@duffel/api/types";
import { getUnitsPerUsd } from "../config/currency.js";
import type { RankedFlight, SelectedSeat } from "../types.js";
import type { BaggageOffer } from "./trueCostRanker.js";

export const SEAT_FEE_USD = 5; // Our fee for each paid seat. Free seats stay free.

export interface SeatOffer extends BaggageOffer {
  total_currency: string;
  passengers: Array<{ id: string }>;
}

export type SeatCell =
  | { type: "seat"; designator: string; serviceId?: string; price?: number; notes?: string[] }
  | { type: "space" };

export interface SeatRow {
  exit?: true;
  sections: SeatCell[][];
}

export interface FlightSeatMap {
  segmentId: string;
  originIata: string;
  destinationIata: string;
  flightNumber: string;
  rows: SeatRow[];
}

interface PricedSeat {
  serviceId: string;
  segmentId: string;
  designator: string;
  price: number;
  airlinePrice: number;
  notes: string[];
}

export interface SeatSelection {
  services: Array<{ id: string; quantity: number }>; // Duffel services to add to the order
  airlineCost: number;
  seats: SelectedSeat[];
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/** Our fee for one paid seat, in the ticket's currency. */
export function getSeatFee(currency: string): number {
  return round2(SEAT_FEE_USD * (getUnitsPerUsd(currency) ?? 1));
}

function readSeat(
  element: SeatMap["cabins"][number]["rows"][number]["sections"][number]["elements"][number],
  segmentId: string,
  offer: SeatOffer
): PricedSeat | null {
  if (element.type !== "seat" && element.type !== "restricted_seat_general") return null;
  const service = element.available_services.find(
    ({ passenger_id }) => passenger_id === offer.passengers[0]?.id
  );
  const airlinePrice = Number(service?.total_amount);
  if (
    !service ||
    service.total_currency !== offer.total_currency ||
    !Number.isFinite(airlinePrice) ||
    airlinePrice < 0
  ) {
    return null;
  }
  return {
    serviceId: service.id,
    segmentId,
    designator: element.designator,
    airlinePrice,
    price: airlinePrice > 0 ? round2(airlinePrice + getSeatFee(offer.total_currency)) : 0,
    notes: [element.name, ...(element.disclosures ?? [])].filter((note): note is string =>
      Boolean(note)
    ),
  };
}

/** The flights of the trip whose seats can be chosen, in travel order. Empty when there are none. */
export function buildSeatMaps(seatMaps: SeatMap[], offer: SeatOffer): FlightSeatMap[] {
  return offer.slices
    .flatMap((slice) => slice.segments)
    .flatMap((segment) => {
      const cabins = seatMaps.find((map) => map.segment_id === segment.id)?.cabins ?? [];
      const rows = cabins.flatMap((cabin) => {
        let hasChoice = false;
        const cabinRows = cabin.rows.map((row): SeatRow => ({
          ...(row.sections.some(({ elements }) => elements.some(({ type }) => type === "exit_row"))
            ? { exit: true as const }
            : {}),
          sections: row.sections.map(({ elements }) =>
            elements
              .filter(({ type }) => type !== "exit_row")
              .map((element): SeatCell => {
                if (element.type !== "seat" && element.type !== "restricted_seat_general") {
                  return { type: "space" };
                }
                const seat = readSeat(element, segment.id, offer);
                if (!seat) return { type: "seat", designator: element.designator };
                hasChoice = true;
                const { designator, serviceId, price, notes } = seat;
                return { type: "seat", designator, serviceId, price, notes };
              })
          ),
        }));
        return hasChoice ? cabinRows : [];
      });
      if (rows.length === 0) return [];
      return [
        {
          segmentId: segment.id,
          originIata: segment.origin?.iata_code ?? "",
          destinationIata: segment.destination?.iata_code ?? "",
          flightNumber: `${segment.marketing_carrier?.iata_code ?? ""}${segment.marketing_carrier_flight_number ?? ""}`,
          rows,
        },
      ];
    });
}

/** Prices the picked seats from a live map. Null if one is gone or two are on the same flight. */
export function selectSeats(
  seatMaps: SeatMap[],
  offer: SeatOffer,
  serviceIds: string[]
): SeatSelection | null {
  const segments = offer.slices.flatMap((slice) => slice.segments);
  const available = seatMaps.flatMap((map) =>
    map.cabins.flatMap(({ rows }) =>
      rows.flatMap(({ sections }) =>
        sections.flatMap(({ elements }) =>
          elements.flatMap((element) => readSeat(element, map.segment_id, offer) ?? [])
        )
      )
    )
  );
  const picked = serviceIds.map((id) => available.find((seat) => seat.serviceId === id));
  const seats = picked.filter((seat): seat is PricedSeat => seat !== undefined);
  const flights = new Set(seats.map((seat) => seat.segmentId));
  if (
    seats.length !== serviceIds.length ||
    flights.size !== seats.length ||
    seats.some((seat) => !segments.some(({ id }) => id === seat.segmentId))
  ) {
    return null;
  }

  return {
    services: seats.map(({ serviceId }) => ({ id: serviceId, quantity: 1 })),
    airlineCost: round2(seats.reduce((sum, { airlinePrice }) => sum + airlinePrice, 0)),
    seats: segments.flatMap(({ id, origin, destination }) =>
      seats
        .filter((seat) => seat.segmentId === id)
        .map(({ segmentId, designator, price }) => ({
          segmentId,
          designator,
          price,
          originIata: origin?.iata_code ?? "",
          destinationIata: destination?.iata_code ?? "",
        }))
    ),
  };
}

/** The flight with exactly these seats in its price. An empty list removes earlier ones. */
export function withSeats(flight: RankedFlight, seats: SelectedSeat[]): RankedFlight {
  const { seats: _oldSeats, ...rest } = flight;
  const { seatFee: oldFee = 0, ...trueCost } = flight.trueCost;
  const seatFee = round2(seats.reduce((sum, { price }) => sum + price, 0));
  return {
    ...rest,
    ...(seats.length > 0 ? { seats } : {}),
    trueCost: {
      ...trueCost,
      ...(seats.length > 0 ? { seatFee } : {}),
      totalTrueCost: round2(trueCost.totalTrueCost - oldFee + seatFee),
    },
  };
}
