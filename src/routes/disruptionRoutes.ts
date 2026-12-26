// src/routes/disruptionRoutes.ts
import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { isPublicDeployment } from "../config/environment.js";
import { getSupabaseClient } from "../config/supabase.js";
import {
  confirmDisruptionRebooking,
  runDisruptionAgent,
  type ConfirmRebookingInput,
  type ConfirmRebookingResult,
  type TriggerDisruptionInput,
} from "../agents/disruptionAgent.js";

const CONFIRM_HTTP_STATUS: Partial<Record<ConfirmRebookingResult["code"], number>> = {
  DISRUPTION_NOT_FOUND: 404,
  OFFER_NOT_PRESENTED: 400,
  PASSENGER_DETAILS_REQUIRED: 422,
  OFFER_EXPIRED_NO_REPLACEMENT: 409,
  CONFIRMATION_REQUIRED: 409,
  ALREADY_REBOOKED: 409,
  BOOKING_CHECK_FAILED: 503,
  ORDER_STATUS_UNKNOWN: 502,
};

function isSameSecret(given: string, expected: string): boolean {
  const hash = (value: string) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(hash(given), hash(expected));
}

/**
 * These endpoints book flights and read travelers' disruptions, so they need the team's key
 * in the x-disruption-key header. Without a configured key they only work locally.
 */
function requireDisruptionKey(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.DISRUPTION_API_KEY?.trim();
  if (!expected) {
    if (!isPublicDeployment()) {
      next();
      return;
    }
    res.status(503).json({ error: "Agent 3 is off until DISRUPTION_API_KEY is set." });
    return;
  }
  if (!isSameSecret(req.header("x-disruption-key") ?? "", expected)) {
    res.status(401).json({ error: "Missing or wrong Agent 3 key." });
    return;
  }
  next();
}

async function handleTrigger(req: Request, res: Response): Promise<void> {
  res.json(await runDisruptionAgent((req.body ?? {}) as TriggerDisruptionInput));
}

async function handleConfirm(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Partial<ConfirmRebookingInput>;
  if (typeof body.disruptionEventId !== "string" || typeof body.offerId !== "string") {
    res.status(400).json({
      success: false,
      code: "INVALID_REQUEST",
      message: "Both disruptionEventId and offerId are required.",
    });
    return;
  }

  const result = await confirmDisruptionRebooking({
    disruptionEventId: body.disruptionEventId,
    offerId: body.offerId,
    simulateExpiredOffer: Boolean(body.simulateExpiredOffer),
    passengers: body.passengers,
  });
  res.status(CONFIRM_HTTP_STATUS[result.code] ?? 200).json(result);
}

async function handleList(_req: Request, res: Response): Promise<void> {
  const supabase = getSupabaseClient();
  const [events, rebookings] = await Promise.all([
    supabase
      .from("disruption_events")
      .select(
        "id, flight_number, origin_iata, destination_iata, departure_date, status, delay_minutes, severity, recovery_status, passenger_count, latency_ms, created_at"
      )
      .order("created_at", { ascending: false })
      .limit(10),
    supabase
      .from("disruption_rebookings")
      .select(
        "id, disruption_event_id, new_pnr, duffel_order_id, airline_name, flight_number, passenger_count, total_paid, currency, status, latency_ms, created_at"
      )
      .order("created_at", { ascending: false })
      .limit(10),
  ]);
  const error = events.error ?? rebookings.error;
  if (error) throw new Error(`Supabase disruption list failed: ${error.message}`);
  res.json({ source: "supabase", events: events.data, rebookings: rebookings.data });
}

export const disruptionRouter = Router();
disruptionRouter.post("/webhook/disruption", requireDisruptionKey, handleTrigger);
disruptionRouter.post("/api/trigger-disruption", requireDisruptionKey, handleTrigger);
disruptionRouter.post("/api/confirm-rebooking", requireDisruptionKey, handleConfirm);
disruptionRouter.get("/api/disruptions", requireDisruptionKey, handleList);
