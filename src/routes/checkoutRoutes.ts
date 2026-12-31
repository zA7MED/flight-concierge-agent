// src/routes/checkoutRoutes.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import type { CreateOrder, CreateOrderPassenger, SeatMap } from "@duffel/api/types";
import {
  getDuffelClient,
  getDuffelErrorInfo,
  getDuffelOfferById,
  getDuffelSeatMaps,
} from "../config/duffel.js";
import {
  getBookedOrdersByPhone,
  getCheckoutSessionByToken,
  getOrCreateSession,
  getSavedProfileByPhone,
  inferGenderFromTitle,
  saveBookedOrder,
  switchCheckoutSessionStatus,
  updateCheckoutSessionStatus,
  upsertSession,
} from "../config/supabase.js";
import {
  toE164PhoneNumber,
  type SendWhatsAppResult,
} from "../config/twilio.js";
import { isWebChatId } from "../config/webChat.js";
import { sendWhatsAppNotification } from "../config/whatsapp.js";
import {
  buildBookedOrder,
  findBookingOfCheckout,
  findDuffelOrder,
  settleFailedCheckout,
  type CheckoutRecoveryDeps,
  type DuffelCreatedOrderLike,
} from "../services/checkoutRecovery.js";
import { formatBookingConfirmation } from "../services/chatMessages.js";
import { getCarePrice, withDisruptionCare } from "../services/disruptionCare.js";
import { SUPPORT_EMAIL } from "../services/support.js";
import {
  buildSeatMaps,
  getSeatFee,
  selectSeats,
  withSeats,
  type SeatOffer,
} from "../services/seatSelection.js";
import { appendConversationTurn } from "../services/sessionHistory.js";
import { selectCheckedBags } from "../services/trueCostRanker.js";
import type {
  AgentSessionState,
  BookedOrder,
  CheckoutSession,
  SavedProfile,
  SupportedLanguage,
} from "../types.js";

function resolveCheckoutHtmlPath(): string {
  const candidates = [
    path.resolve(__dirname, "../../public/checkout.html"),
    path.resolve(process.cwd(), "public/checkout.html"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

const ORDER_TIMEOUT_MS = 30_000;
const SEAT_MAP_TIMEOUT_MS = 10_000;
const MAX_SEATS = 8; // One per flight of the trip

export interface DuffelLiveOfferForOrder extends SeatOffer {
  id: string;
  expires_at: string;
  total_amount: string;
  passenger_identity_documents_required?: boolean;
}

export interface CheckoutRouteDeps extends CheckoutRecoveryDeps {
  getCheckoutSessionByToken: (token: string) => Promise<CheckoutSession | null>;
  switchCheckoutSessionStatus: (
    sessionId: string,
    from: CheckoutSession["status"],
    to: CheckoutSession["status"],
    flightSummary?: CheckoutSession["flightSummary"]
  ) => Promise<boolean>;
  getOrCreateSession: (phoneNumber: string) => Promise<AgentSessionState>;
  upsertSession: (session: AgentSessionState) => Promise<AgentSessionState>;
  getDuffelOfferById: (offerId: string) => Promise<DuffelLiveOfferForOrder>;
  getSeatMaps: (offerId: string) => Promise<SeatMap[]>;
  createDuffelOrder: (payload: CreateOrder) => Promise<DuffelCreatedOrderLike>;
  sendWhatsApp: (to: string, body: string) => Promise<SendWhatsAppResult>;
}

const defaultDeps: CheckoutRouteDeps = {
  getCheckoutSessionByToken,
  updateCheckoutSessionStatus,
  switchCheckoutSessionStatus,
  getSavedProfileByPhone,
  getOrCreateSession,
  upsertSession,
  saveBookedOrder,
  getBookedOrdersByPhone,
  getDuffelOfferById: async (offerId: string) =>
    await getDuffelOfferById(offerId),
  getSeatMaps: (offerId) => getDuffelSeatMaps(offerId, SEAT_MAP_TIMEOUT_MS),
  createDuffelOrder: async (payload: CreateOrder) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("Duffel did not answer in time")),
        ORDER_TIMEOUT_MS
      );
    });
    try {
      const res = await Promise.race([getDuffelClient().orders.create(payload), timeout]);
      return res.data;
    } finally {
      clearTimeout(timer);
    }
  },
  findDuffelOrder,
  sendWhatsApp: async (to, body) => {
    // The web chat page shows saved messages
    if (isWebChatId(to)) await appendConversationTurn(to, "assistant", "search_agent", body);
    return sendWhatsAppNotification(to, body);
  },
  nowMs: () => Date.now(),
};

function maskPassport(passportNumber?: string | null): string | null {
  if (!passportNumber) return null;
  const trimmed = passportNumber.trim();
  if (trimmed.length <= 4) return "••••";
  return `${"•".repeat(trimmed.length - 4)}${trimmed.slice(-4)}`;
}

function getParamString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return (value[0] ?? "").trim();
  return (value ?? "").trim();
}

function isDuffelExpiredError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const status =
    (err as { meta?: { status?: number }; status?: number })?.meta?.status ??
    (err as { status?: number })?.status;
  if (status === 404 || status === 410) return true;
  return /expired|no longer available|not found|offer_no_longer_available/i.test(
    message
  );
}

function isPastExpiry(checkout: CheckoutSession, now: number): boolean {
  return (
    checkout.status === "expired" ||
    Date.parse(checkout.expiresAt) <= now ||
    Date.parse(checkout.flightSummary.offerExpiresAt) <= now
  );
}

/** The seats picked on the page. Null when the request is malformed. */
function readSeatServiceIds(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SEATS) return null;
  const ids = value.filter((id): id is string => typeof id === "string" && id !== "");
  return ids.length === value.length && new Set(ids).size === ids.length ? ids : null;
}

/**
 * Explains in the traveler's language what went wrong.
 */
const CHECKOUT_ERRORS = {
  price_changed: {
    en: "The airline changed this price, so nothing was booked. Message me in the chat for the new price.",
    ar: "غيّرت شركة الطيران السعر، ولم يتم حجز أي شيء. راسلني في المحادثة للحصول على السعر الجديد.",
  },
  bags_unavailable: {
    en: "The airline no longer sells the extra bag for this flight, so nothing was booked. Message me in the chat for other options.",
    ar: "لم تعد شركة الطيران توفر الشنطة الإضافية لهذه الرحلة، ولم يتم حجز أي شيء. راسلني في المحادثة لخيارات أخرى.",
  },
  seat_unavailable: {
    en: "That seat is no longer available at this price, so nothing was booked. Choose another seat, or continue without one.",
    ar: "لم يعد هذا المقعد متاحاً بهذا السعر، ولم يتم حجز أي شيء. اختر مقعداً آخر أو تابع بدون اختيار مقعد.",
  },
  total_changed: {
    en: "The total changed, so nothing was booked. Check the new total and try again.",
    ar: "تغيّر السعر الإجمالي، ولم يتم حجز أي شيء. راجع السعر الجديد وحاول مرة أخرى.",
  },
  expired: {
    en: "This link has expired and nothing was booked. Message me in the chat for the latest prices.",
    ar: "انتهت صلاحية هذا الرابط ولم يتم حجز أي شيء. راسلني في المحادثة للحصول على أحدث الأسعار.",
  },
  not_issued: {
    en: "This payment did not go through: no ticket was issued and nothing was charged. Message me in the chat for a new link.",
    ar: "لم تكتمل عملية الدفع: لم تصدر تذكرة ولم يتم خصم أي مبلغ. راسلني في المحادثة للحصول على رابط جديد.",
  },
  refused: {
    en: "The airline did not accept this booking, so nothing was booked. Try again, or message me in the chat.",
    ar: "لم تقبل شركة الطيران هذا الحجز، ولم يتم حجز أي شيء. حاول مرة أخرى أو راسلني في المحادثة.",
  },
  in_progress: {
    en: "This booking is still being processed. Don't pay again. Open this link again in a few minutes, or ask me in the chat to show your booking.",
    ar: "هذا الحجز قيد المعالجة. لا تكرر الدفع. افتح الرابط مرة أخرى بعد بضع دقائق، أو اطلب مني في المحادثة عرض حجزك.",
  },
  unknown: {
    en: `The airline has not confirmed your ticket yet. Don't pay again. Open this link again in a few minutes, or ask me in the chat to show your booking. If it stays like this, email ${SUPPORT_EMAIL}.`,
    ar: `لم تؤكد شركة الطيران تذكرتك بعد. لا تكرر الدفع. افتح الرابط مرة أخرى بعد بضع دقائق، أو اطلب مني في المحادثة عرض حجزك. إذا لم يتغير شيء، راسلنا على ${SUPPORT_EMAIL}.`,
  },
  no_traveler: {
    en: "Your traveler details are missing, so nothing was booked. Message me in the chat to add them.",
    ar: "بيانات المسافر غير موجودة، ولم يتم حجز أي شيء. راسلني في المحادثة لإضافتها.",
  },
  server_error: {
    en: "Something went wrong. Before paying again, ask me in the chat to show your booking.",
    ar: "حدث خطأ. قبل أن تدفع مرة أخرى، اطلب مني في المحادثة عرض حجزك.",
  },
} as const;

function buildDuffelOrderPayload(
  liveOffer: DuffelLiveOfferForOrder,
  checkout: CheckoutSession,
  profile: SavedProfile,
  services: Array<{ id: string; quantity: number }>,
  paymentAmount: number
): CreateOrder {
  const primaryOfferPax = liveOffer.passengers[0];
  if (!primaryOfferPax?.id) {
    throw new Error("Live Duffel offer is missing passenger ID.");
  }

  const passenger: CreateOrderPassenger = {
    id: primaryOfferPax.id,
    title: profile.title,
    gender: profile.gender ?? inferGenderFromTitle(profile.title),
    given_name: profile.givenName,
    family_name: profile.familyName,
    born_on: profile.dateOfBirth,
    email: profile.email,
    phone_number: toE164PhoneNumber(profile.phoneNumber),
  };

  if (
    liveOffer.passenger_identity_documents_required &&
    profile.passportNumber &&
    profile.passportExpiry &&
    profile.nationality
  ) {
    passenger.identity_documents = [
      {
        type: "passport",
        unique_identifier: profile.passportNumber,
        expires_on: profile.passportExpiry,
        issuing_country_code: profile.nationality.toUpperCase(),
      },
    ];
  }

  return {
    type: "instant",
    selected_offers: [liveOffer.id],
    passengers: [passenger],
    ...(services.length > 0 ? { services } : {}),
    payments: [
      {
        type: "balance",
        amount: paymentAmount.toFixed(2),
        currency: liveOffer.total_currency,
      },
    ],
    metadata: {
      checkout_session_id: checkout.sessionId,
      source: "whatsapp_checkout_safety_gate",
    },
  };
}

export function createCheckoutRouter(
  deps: CheckoutRouteDeps = defaultDeps
): Router {
  const router = Router();

  /** Finishes an interrupted payment, and sends the confirmation that was never sent. */
  const settle = async (
    checkout: CheckoutSession,
    session: AgentSessionState | null,
    language: SupportedLanguage
  ) => {
    const settled = await settleFailedCheckout(checkout, deps);
    if (settled.status === "booked") {
      if (session) {
        session.latestOrderId = settled.order.id;
        session.activeCheckoutSessionId = null;
        await deps.upsertSession(session).catch(() => undefined);
      }
      await deps
        .sendWhatsApp(checkout.phoneNumber, formatBookingConfirmation(settled.order, language))
        .catch(() => undefined);
    }
    return settled.status;
  };

  /**
   * Serves the mobile-first 1-page "Confirm & Pay (3DS Sim)" HTML page.
   */
  router.get("/checkout/:token", (_req: Request, res: Response) => {
    res.sendFile(resolveCheckoutHtmlPath());
  });

  /**
   * Returns live checkout session metadata, masked traveler vault details,
   * fare rules, and True-Cost breakdown for public/checkout.html.
   */
  router.get("/api/checkout/:token", async (req: Request, res: Response) => {
    const token = getParamString(req.params.token);
    if (!token) {
      res.status(400).json({ error: "Missing checkout token." });
      return;
    }

    try {
      const checkout = await deps.getCheckoutSessionByToken(token);
      if (!checkout) {
        res.status(404).json({ error: "Checkout link not found or invalid." });
        return;
      }

      const [profile, session] = await Promise.all([
        deps.getSavedProfileByPhone(checkout.phoneNumber),
        deps.getOrCreateSession(checkout.phoneNumber).catch(() => null),
      ]);

      const language: SupportedLanguage =
        session?.language ?? profile?.preferredLanguage ?? "en";

      if (checkout.status === "failed") {
        const result = await settle(checkout, session, language);
        if (result === "unknown") {
          res.status(409).json({ language, error: CHECKOUT_ERRORS.in_progress[language] });
          return;
        }
        if (result === "not_booked") {
          res.status(410).json({
            expired: true,
            reason: "not_issued",
            language,
            error: CHECKOUT_ERRORS.not_issued[language],
          });
          return;
        }
        checkout.status = "confirmed";
      }

      // If already confirmed, show the booking made with this link (no double-charge)
      if (checkout.status === "confirmed") {
        const existingOrder = await findBookingOfCheckout(checkout, deps).catch(() => null);

        res.status(200).json({
          sessionId: checkout.sessionId,
          status: "confirmed",
          language,
          expiresAt: checkout.expiresAt,
          flightSummary: checkout.flightSummary,
          passenger: profile
            ? {
                fullName: `${profile.givenName} ${profile.familyName}`,
                email: profile.email,
                maskedPassport: maskPassport(profile.passportNumber),
              }
            : null,
          existingOrder: existingOrder
            ? {
                id: existingOrder.id,
                duffelOrderId: existingOrder.duffelOrderId,
                bookingReferencePNR: existingOrder.bookingReferencePNR,
              }
            : null,
        });
        return;
      }

      if (isPastExpiry(checkout, deps.nowMs())) {
        if (checkout.status !== "expired") {
          await deps
            .updateCheckoutSessionStatus(checkout.sessionId, "expired")
            .catch(() => undefined);
        }
        res.status(410).json({
          expired: true,
          language,
          error: CHECKOUT_ERRORS.expired[language],
        });
        return;
      }

      res.status(200).json({
        sessionId: checkout.sessionId,
        status: checkout.status,
        language,
        expiresAt: checkout.expiresAt,
        // Extras stay saved after a refused payment; the traveler picks them again
        flightSummary: withDisruptionCare(withSeats(checkout.flightSummary, []), false),
        carePrice: getCarePrice(checkout.flightSummary.trueCost.currency),
        passenger: profile
          ? {
              fullName: `${profile.givenName} ${profile.familyName}`,
              email: profile.email,
              maskedPassport: maskPassport(profile.passportNumber),
            }
          : null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[CheckoutRoutes] GET /api/checkout failed: ${msg}`);
      res.status(500).json({ error: "Failed to load checkout session." });
    }
  });

  /**
   * Returns the seats that can be picked, with our fee in the price. Choosing a seat is
   * optional, so any problem just returns no flights and the page hides the seat map.
   */
  router.get("/api/checkout/:token/seats", async (req: Request, res: Response) => {
    try {
      const checkout = await deps.getCheckoutSessionByToken(getParamString(req.params.token));
      if (!checkout || checkout.status !== "pending" || isPastExpiry(checkout, deps.nowMs())) {
        res.status(200).json({ flights: [] });
        return;
      }
      const [offer, seatMaps] = await Promise.all([
        deps.getDuffelOfferById(checkout.offerId),
        deps.getSeatMaps(checkout.offerId),
      ]);
      res.status(200).json({
        currency: offer.total_currency,
        feePerSeat: getSeatFee(offer.total_currency),
        flights: buildSeatMaps(seatMaps, offer),
      });
    } catch (err) {
      console.error(`[CheckoutRoutes] Seat maps failed: ${getDuffelErrorInfo(err).message}`);
      res.status(200).json({ flights: [] });
    }
  });

  /**
   * HARD SAFETY WALL ENDPOINT:
   * Triggered ONLY by explicit human click on "Confirm & Pay" in public/checkout.html.
   * Calls Duffel POST /air/orders, persists PNR in Supabase, and sends the confirmation to the chat.
   */
  router.post("/api/confirm-booking", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      token?: unknown;
      acceptFareRules?: unknown;
      simulated3dsApproved?: unknown;
      seatServiceIds?: unknown;
      disruptionCare?: unknown;
      expectedTotal?: unknown; // The total on the page, required when an extra is picked
    };

    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (!token) {
      res.status(400).json({ error: "Missing required 'token'." });
      return;
    }

    if (body.acceptFareRules !== true) {
      res.status(400).json({
        error:
          "Please confirm the traveler details, total price and fare rules first (acceptFareRules=true).",
      });
      return;
    }

    const seatServiceIds = readSeatServiceIds(body.seatServiceIds);
    if (!seatServiceIds) {
      res.status(400).json({ error: "Invalid 'seatServiceIds'." });
      return;
    }

    if (body.disruptionCare !== undefined && typeof body.disruptionCare !== "boolean") {
      res.status(400).json({ error: "Invalid 'disruptionCare'." });
      return;
    }
    const wantsCare = body.disruptionCare === true;

    let language: SupportedLanguage = "en";
    try {
      const checkout = await deps.getCheckoutSessionByToken(token);
      if (!checkout) {
        res.status(404).json({ error: "Checkout session not found." });
        return;
      }

      const [profile, session] = await Promise.all([
        deps.getSavedProfileByPhone(checkout.phoneNumber),
        deps.getOrCreateSession(checkout.phoneNumber),
      ]);
      language = session.language ?? profile?.preferredLanguage ?? "en";

      if (checkout.status === "failed") {
        const result = await settle(checkout, session, language);
        if (result === "unknown") {
          res.status(409).json({ error: CHECKOUT_ERRORS.in_progress[language] });
          return;
        }
        if (result === "not_booked") {
          res.status(410).json({
            expired: true,
            reason: "not_issued",
            error: CHECKOUT_ERRORS.not_issued[language],
          });
          return;
        }
        checkout.status = "confirmed";
      }

      // Replay / double-booking guard
      if (checkout.status === "confirmed") {
        res.status(409).json({
          error: "This checkout link has already been confirmed and ticketed.",
          alreadyConfirmed: true,
        });
        return;
      }

      // Expiry guard
      if (isPastExpiry(checkout, deps.nowMs())) {
        if (checkout.status !== "expired") {
          await deps.updateCheckoutSessionStatus(checkout.sessionId, "expired");
        }
        res.status(410).json({
          expired: true,
          error: CHECKOUT_ERRORS.expired[language],
        });
        return;
      }

      if (!profile) {
        res.status(422).json({ error: CHECKOUT_ERRORS.no_traveler[language] });
        return;
      }

      // Verify live Duffel offer immediately prior to order creation
      let liveOffer: DuffelLiveOfferForOrder;
      try {
        liveOffer = await deps.getDuffelOfferById(checkout.offerId);
      } catch (err) {
        if (isDuffelExpiredError(err)) {
          await deps.updateCheckoutSessionStatus(checkout.sessionId, "expired");
          res.status(410).json({
            expired: true,
            error: CHECKOUT_ERRORS.expired[language],
          });
          return;
        }
        throw err;
      }

      if (Date.parse(liveOffer.expires_at) <= deps.nowMs()) {
        await deps.updateCheckoutSessionStatus(checkout.sessionId, "expired");
        res.status(410).json({
          expired: true,
          error: CHECKOUT_ERRORS.expired[language],
        });
        return;
      }

      // Book only what the traveler agreed to on this page: same price, same bags
      const agreed = checkout.flightSummary;
      const bags = selectCheckedBags(
        liveOffer,
        agreed.requestedCheckedBags ?? agreed.checkedBagsIncluded
      );
      const agreedAmount = agreed.trueCost.baseFare + agreed.trueCost.mandatoryBagFee;
      const liveAmount = Number(liveOffer.total_amount) + bags.cost;
      const priceChanged =
        liveOffer.total_currency !== agreed.trueCost.currency ||
        Math.abs(liveAmount - agreedAmount) >= 0.01;

      if (bags.unpriced > 0 || priceChanged) {
        await deps.updateCheckoutSessionStatus(checkout.sessionId, "expired");
        const reason = bags.unpriced > 0 ? "bags_unavailable" : "price_changed";
        res.status(410).json({ expired: true, reason, error: CHECKOUT_ERRORS[reason][language] });
        return;
      }

      // Seats are priced again from the live map, and must match the total on the page
      const seats =
        seatServiceIds.length > 0
          ? selectSeats(
              await deps.getSeatMaps(checkout.offerId).catch(() => []),
              liveOffer,
              seatServiceIds
            )
          : { services: [], airlineCost: 0, seats: [] };
      const flightToBook = withDisruptionCare(withSeats(agreed, seats?.seats ?? []), wantsCare);
      const totalChanged =
        (seatServiceIds.length > 0 || wantsCare) &&
        !(Math.abs(flightToBook.trueCost.totalTrueCost - Number(body.expectedTotal)) < 0.01);
      if (!seats || totalChanged) {
        const reason = seatServiceIds.length > 0 ? "seat_unavailable" : "total_changed";
        res.status(409).json({ reason, error: CHECKOUT_ERRORS[reason][language] });
        return;
      }

      const orderPayload = buildDuffelOrderPayload(
        liveOffer,
        checkout,
        profile,
        [...bags.services, ...seats.services],
        liveAmount + seats.airlineCost
      );

      // "failed" blocks every other click until this order is known to have succeeded. The
      // extras are saved with it, so an interrupted payment is still recorded correctly.
      if (
        !(await deps.switchCheckoutSessionStatus(
          checkout.sessionId,
          checkout.status,
          "failed",
          flightToBook
        ))
      ) {
        res.status(409).json({ error: CHECKOUT_ERRORS.in_progress[language] });
        return;
      }

      let duffelOrder: DuffelCreatedOrderLike;
      try {
        duffelOrder = await deps.createDuffelOrder(orderPayload);
      } catch (err) {
        const { status, message: errMsg } = getDuffelErrorInfo(err);
        console.error(
          `[CheckoutRoutes] Duffel POST /air/orders failed for session=${checkout.sessionId}: ${errMsg}`
        );

        if (status !== null && status < 500) {
          // Duffel refused the order, so trying again is safe
          const expired = isDuffelExpiredError(err) || /expired|no longer available/i.test(errMsg);
          await deps.updateCheckoutSessionStatus(
            checkout.sessionId,
            expired ? "expired" : "pending"
          );
          res.status(expired ? 410 : 502).json({
            ...(expired ? { expired } : {}),
            error: CHECKOUT_ERRORS[expired ? "expired" : "refused"][language],
          });
          return;
        }

        const existing = await deps.findDuffelOrder(checkout.sessionId).catch(() => null);
        if (!existing) {
          res.status(502).json({ error: CHECKOUT_ERRORS.unknown[language] });
          return;
        }
        duffelOrder = existing;
      }

      const bookedOrder = buildBookedOrder(
        { ...checkout, flightSummary: flightToBook },
        duffelOrder,
        profile,
        deps.nowMs()
      );

      // The ticket exists now, so a database problem must not look like a failed booking
      let savedOrder = bookedOrder;
      try {
        savedOrder = await deps.saveBookedOrder(bookedOrder);
        await deps.updateCheckoutSessionStatus(checkout.sessionId, "confirmed");
        session.latestOrderId = savedOrder.id;
        session.activeCheckoutSessionId = null;
        session.activeAgent = "search_agent";
        await deps.upsertSession(session);
      } catch (err) {
        console.error(
          `[CheckoutRoutes] Ticket issued but not fully saved: PNR=${duffelOrder.booking_reference} duffelOrderId=${duffelOrder.id} session=${checkout.sessionId}: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      const confirmationMsg = formatBookingConfirmation(savedOrder, language);

      const waTicketResult = await deps.sendWhatsApp(
        checkout.phoneNumber,
        confirmationMsg
      );

      console.info(
        `[CheckoutRoutes] Issued PNR=${savedOrder.bookingReferencePNR} duffelOrderId=${savedOrder.duffelOrderId} orderId=${savedOrder.id} waTicket=${waTicketResult.sent}`
      );

      res.status(200).json({
        ok: true,
        // Never send the passenger's passport or birth date to the browser
        order: {
          id: savedOrder.id,
          duffelOrderId: savedOrder.duffelOrderId,
          bookingReferencePNR: savedOrder.bookingReferencePNR,
          totalPaid: savedOrder.totalPaid,
          currency: savedOrder.currency,
          flight: savedOrder.flight,
        },
        whatsappDelivered: waTicketResult.sent,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[CheckoutRoutes] POST /api/confirm-booking error: ${msg}`);
      res.status(500).json({ error: CHECKOUT_ERRORS.server_error[language] });
    }
  });

  return router;
}

export const checkoutRouter = createCheckoutRouter();
