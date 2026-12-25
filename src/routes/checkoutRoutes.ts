// src/routes/checkoutRoutes.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import type { CreateOrder, CreateOrderPassenger, CreateOrderService } from "@duffel/api/types";
import { getDuffelClient, getDuffelOfferById } from "../config/duffel.js";
import {
  getBookedOrderById,
  getCheckoutSessionByToken,
  getOrCreateSession,
  getSavedProfileByPhone,
  inferGenderFromTitle,
  saveBookedOrder,
  updateCheckoutSessionStatus,
  upsertSession,
} from "../config/supabase.js";
import {
  toE164PhoneNumber,
  type SendWhatsAppResult,
} from "../config/twilio.js";
import { sendWhatsAppNotification } from "../config/whatsapp.js";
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

export interface DuffelLiveOfferForOrder {
  id: string;
  expires_at: string;
  total_amount: string;
  total_currency: string;
  passenger_identity_documents_required?: boolean;
  passengers: Array<{ id: string }>;
  available_services?: Array<{
    id: string;
    type: string;
    maximum_quantity?: number;
    total_amount: string;
    total_currency: string;
    metadata?: { type?: string };
  }>;
}

export interface DuffelCreatedOrderLike {
  id: string;
  booking_reference: string;
  total_amount: string;
  total_currency: string;
}

export interface CheckoutRouteDeps {
  getCheckoutSessionByToken: (token: string) => Promise<CheckoutSession | null>;
  updateCheckoutSessionStatus: (
    sessionId: string,
    status: CheckoutSession["status"]
  ) => Promise<void>;
  getSavedProfileByPhone: (phoneNumber: string) => Promise<SavedProfile | null>;
  getOrCreateSession: (phoneNumber: string) => Promise<AgentSessionState>;
  upsertSession: (session: AgentSessionState) => Promise<AgentSessionState>;
  saveBookedOrder: (order: BookedOrder) => Promise<BookedOrder>;
  getBookedOrderById: (orderId: string) => Promise<BookedOrder | null>;
  getDuffelOfferById: (offerId: string) => Promise<DuffelLiveOfferForOrder>;
  createDuffelOrder: (payload: CreateOrder) => Promise<DuffelCreatedOrderLike>;
  sendWhatsApp: (to: string, body: string) => Promise<SendWhatsAppResult>;
  nowMs: () => number;
}

const defaultDeps: CheckoutRouteDeps = {
  getCheckoutSessionByToken,
  updateCheckoutSessionStatus,
  getSavedProfileByPhone,
  getOrCreateSession,
  upsertSession,
  saveBookedOrder,
  getBookedOrderById,
  getDuffelOfferById: async (offerId: string) =>
    (await getDuffelOfferById(offerId)) as unknown as DuffelLiveOfferForOrder,
  createDuffelOrder: async (payload: CreateOrder) => {
    const duffel = getDuffelClient();
    const res = await duffel.orders.create(payload);
    return {
      id: res.data.id,
      booking_reference: res.data.booking_reference,
      total_amount: res.data.total_amount,
      total_currency: res.data.total_currency,
    };
  },
  sendWhatsApp: sendWhatsAppNotification,
  nowMs: () => Date.now(),
};

const DESTINATION_CITY_NAMES: Record<string, { en: string; ar: string }> = {
  LHR: { en: "London", ar: "لندن" },
  LGW: { en: "London", ar: "لندن" },
  DXB: { en: "Dubai", ar: "دبي" },
  AUH: { en: "Abu Dhabi", ar: "أبوظبي" },
  RUH: { en: "Riyadh", ar: "الرياض" },
  JED: { en: "Jeddah", ar: "جدة" },
  DOH: { en: "Doha", ar: "الدوحة" },
  CAI: { en: "Cairo", ar: "القاهرة" },
  IST: { en: "Istanbul", ar: "إسطنبول" },
  CDG: { en: "Paris", ar: "باريس" },
  KWI: { en: "Kuwait", ar: "الكويت" },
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

/**
 * Formats the post-PNR WhatsApp E-ticket confirmation message (bilingual EN/AR).
 */
export function buildConfirmationWhatsAppMessage(
  order: BookedOrder,
  language: SupportedLanguage
): string {
  const f = order.flight;
  const depDate = f.departureTime.slice(0, 10);
  const depTime = f.departureTime.slice(11, 16);
  const arrTime = f.arrivalTime.slice(11, 16);

  if (language === "ar") {
    return [
      `🎉 *تم تأكيد حجزك بنجاح!*`,
      `• *رقم الحجز (PNR):* \`${order.bookingReferencePNR}\``,
      `• *رقم طلب Duffel:* ${order.duffelOrderId}`,
      `• *المسافر:* ${order.passenger.givenName} ${order.passenger.familyName}`,
      `• *الرحلة:* ${f.airlineName} (${f.flightNumber})`,
      `• *المسار:* ${f.originIata} ← ${f.destinationIata} | ${depDate} (${depTime} - ${arrTime})`,
      `• *الإجمالي المدفوع:* ${order.totalPaid.toFixed(2)} ${order.currency}`,
      ``,
      `🛡️ *حماية التأخير التلقائية مفعّلة:* نراقب رحلتك على مدار الساعة وسننبهك فوراً ببدائل جاهزة لو حصل أي تأخير أو إلغاء.`,
    ].join("\n");
  }

  return [
    `🎉 *Booking Confirmed — Official E-Ticket Issued!*`,
    `• *Airline PNR:* \`${order.bookingReferencePNR}\``,
    `• *Duffel Order ID:* ${order.duffelOrderId}`,
    `• *Traveler:* ${order.passenger.givenName} ${order.passenger.familyName}`,
    `• *Flight:* ${f.airlineName} (${f.flightNumber})`,
    `• *Route:* ${f.originIata} → ${f.destinationIata} | ${depDate} (${depTime} - ${arrTime})`,
    `• *Total Paid (All-In):* ${order.totalPaid.toFixed(2)} ${order.currency}`,
    ``,
    `🛡️ *Autonomous Disruption Protection Active:* We're monitoring your flight 24/7 and will alert you immediately with luggage-matched backup flights if a delay or cancellation hits.`,
  ].join("\n");
}

/**
 * Formats the single Phase 2 Hotel & eSIM cross-sell teaser message sent right after PNR issuance.
 */
export function buildPhase2UpsellMessage(
  destinationIata: string,
  language: SupportedLanguage
): string {
  const city = DESTINATION_CITY_NAMES[destinationIata.toUpperCase()] ?? {
    en: destinationIata.toUpperCase(),
    ar: destinationIata.toUpperCase(),
  };

  if (language === "ar") {
    return [
      `✨ *جهّز رحلتك إلى ${city.ar} (معاينة المرحلة الثانية)*`,
      `• 🏨 *فنادق مختارة عبر Duffel Stays:* فنادق 4 و 5 نجوم قرب وسط ${city.ar} مع إلغاء مجاني.`,
      `• 📶 *شريحة eSIM فورية عبر Airalo:* باقة إنترنت 5GB في ${city.ar} تتفعّل بمجرد الهبوط بدون تجوال.`,
      `_قريباً في تطبيق iOS القادم بحجز فوري بضغطة واحدة عبر Apple Pay!_`,
    ].join("\n");
  }

  return [
    `✨ *Complete your ${city.en} trip (Phase 2 Preview)*`,
    `• 🏨 *Curated Hotels (Duffel Stays):* Hand-picked 4★ & 5★ stays in central ${city.en} with free cancellation.`,
    `• 📶 *Instant Roaming eSIM (Airalo):* 5GB high-speed ${city.en} data eSIM ready the moment you land.`,
    `_Coming soon with 1-tap Apple Pay inside our flagship Phase 2 iOS app!_`,
  ].join("\n");
}

function buildDuffelOrderPayload(
  liveOffer: DuffelLiveOfferForOrder,
  checkout: CheckoutSession,
  profile: SavedProfile,
  requestedBags: number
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

  const services: CreateOrderService[] = [];
  let extraServicesAmount = 0;

  const extraBagsNeeded = Math.max(
    0,
    requestedBags - checkout.flightSummary.checkedBagsIncluded
  );
  if (extraBagsNeeded > 0) {
    const bagService = liveOffer.available_services?.find(
      (svc) =>
        svc.type === "baggage" &&
        svc.metadata?.type === "checked" &&
        svc.total_currency === liveOffer.total_currency
    );

    if (bagService) {
      const qty = Math.min(extraBagsNeeded, bagService.maximum_quantity ?? 1);
      if (qty > 0) {
        services.push({ id: bagService.id, quantity: qty });
        const unit = Number(bagService.total_amount);
        if (Number.isFinite(unit) && unit >= 0) {
          extraServicesAmount += unit * qty;
        }
      }
    }
  }

  const baseAmount = Number(liveOffer.total_amount);
  const paymentAmount = (
    (Number.isFinite(baseAmount) ? baseAmount : 0) + extraServicesAmount
  ).toFixed(2);

  return {
    type: "instant",
    selected_offers: [liveOffer.id],
    passengers: [passenger],
    ...(services.length > 0 ? { services } : {}),
    payments: [
      {
        type: "balance",
        amount: paymentAmount,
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

      // If already confirmed, return existing booking reference cleanly (no double-charge)
      if (checkout.status === "confirmed") {
        const existingOrder = session?.latestOrderId
          ? await deps.getBookedOrderById(session.latestOrderId).catch(() => null)
          : null;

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

      const now = deps.nowMs();
      const sessionExpired =
        checkout.status === "expired" ||
        Date.parse(checkout.expiresAt) <= now ||
        Date.parse(checkout.flightSummary.offerExpiresAt) <= now;

      if (sessionExpired) {
        if (checkout.status !== "expired") {
          await deps
            .updateCheckoutSessionStatus(checkout.sessionId, "expired")
            .catch(() => undefined);
        }
        res.status(410).json({
          expired: true,
          language,
          error:
            "This flight offer or checkout link has expired. Please message us on WhatsApp to refresh live prices.",
        });
        return;
      }

      res.status(200).json({
        sessionId: checkout.sessionId,
        status: checkout.status,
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
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[CheckoutRoutes] GET /api/checkout failed: ${msg}`);
      res.status(500).json({ error: "Failed to load checkout session." });
    }
  });

  /**
   * HARD SAFETY WALL ENDPOINT:
   * Triggered ONLY by explicit human click on "Confirm & Pay" in public/checkout.html.
   * Calls Duffel POST /air/orders, persists PNR in Supabase, and sends WhatsApp confirmation + Phase 2 upsell teaser.
   */
  router.post("/api/confirm-booking", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      token?: unknown;
      acceptFareRules?: unknown;
      simulated3dsApproved?: unknown;
    };

    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (!token) {
      res.status(400).json({ error: "Missing required 'token'." });
      return;
    }

    if (body.acceptFareRules !== true) {
      res.status(400).json({
        error:
          "Explicit fare-rules and all-in True Cost confirmation (acceptFareRules=true) is required before ticketing.",
      });
      return;
    }

    try {
      const checkout = await deps.getCheckoutSessionByToken(token);
      if (!checkout) {
        res.status(404).json({ error: "Checkout session not found." });
        return;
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
      const now = deps.nowMs();
      const isExpired =
        checkout.status === "expired" ||
        Date.parse(checkout.expiresAt) <= now ||
        Date.parse(checkout.flightSummary.offerExpiresAt) <= now;

      if (isExpired) {
        if (checkout.status !== "expired") {
          await deps.updateCheckoutSessionStatus(checkout.sessionId, "expired");
        }
        res.status(410).json({
          expired: true,
          error:
            "This flight offer has expired before confirmation. Please ask on WhatsApp for refreshed fares.",
        });
        return;
      }

      const [profile, session] = await Promise.all([
        deps.getSavedProfileByPhone(checkout.phoneNumber),
        deps.getOrCreateSession(checkout.phoneNumber),
      ]);

      if (!profile) {
        res.status(422).json({
          error: "Saved traveler profile not found for this checkout session.",
        });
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
            error:
              "Duffel reported that this flight offer expired. Please ask on WhatsApp for fresh options.",
          });
          return;
        }
        throw err;
      }

      if (Date.parse(liveOffer.expires_at) <= deps.nowMs()) {
        await deps.updateCheckoutSessionStatus(checkout.sessionId, "expired");
        res.status(410).json({
          expired: true,
          error:
            "This flight offer just expired on Duffel. Please ask on WhatsApp for fresh options.",
        });
        return;
      }

      const requestedBags =
        session.lastSearchCriteria?.checkedBags ??
        profile.defaultCheckedBags ??
        checkout.flightSummary.checkedBagsIncluded;

      const orderPayload = buildDuffelOrderPayload(
        liveOffer,
        checkout,
        profile,
        requestedBags
      );

      let duffelOrder: DuffelCreatedOrderLike;
      try {
        duffelOrder = await deps.createDuffelOrder(orderPayload);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await deps.updateCheckoutSessionStatus(checkout.sessionId, "failed");
        console.error(
          `[CheckoutRoutes] Duffel POST /air/orders failed for session=${checkout.sessionId}: ${errMsg}`
        );
        res.status(502).json({
          error: `Airline booking failed in Duffel Sandbox: ${errMsg}`,
        });
        return;
      }

      const bookedOrder: BookedOrder = {
        id: `ord_local_${crypto.randomUUID()}`,
        duffelOrderId: duffelOrder.id,
        bookingReferencePNR: duffelOrder.booking_reference,
        phoneNumber: checkout.phoneNumber,
        passenger: profile,
        flight: checkout.flightSummary,
        totalPaid: checkout.flightSummary.trueCost.totalTrueCost,
        currency:
          duffelOrder.total_currency || checkout.flightSummary.trueCost.currency,
        status: "confirmed",
        createdAt: new Date(deps.nowMs()).toISOString(),
      };

      const savedOrder = await deps.saveBookedOrder(bookedOrder);
      await deps.updateCheckoutSessionStatus(checkout.sessionId, "confirmed");

      session.latestOrderId = savedOrder.id;
      session.activeCheckoutSessionId = null;
      session.activeAgent = "search_agent";
      await deps.upsertSession(session);

      const language: SupportedLanguage =
        session.language ?? profile.preferredLanguage ?? "en";
      const confirmationMsg = buildConfirmationWhatsAppMessage(
        savedOrder,
        language
      );
      const upsellMsg = buildPhase2UpsellMessage(
        savedOrder.flight.destinationIata,
        language
      );

      const waTicketResult = await deps.sendWhatsApp(
        checkout.phoneNumber,
        confirmationMsg
      );
      const waUpsellResult = await deps.sendWhatsApp(
        checkout.phoneNumber,
        upsellMsg
      );

      console.info(
        `[CheckoutRoutes] Issued PNR=${savedOrder.bookingReferencePNR} duffelOrderId=${savedOrder.duffelOrderId} orderId=${savedOrder.id} waTicket=${waTicketResult.sent} waUpsell=${waUpsellResult.sent}`
      );

      res.status(200).json({
        ok: true,
        order: savedOrder,
        whatsappDelivered: waTicketResult.sent,
        upsellDelivered: waUpsellResult.sent,
        upsellMessage: upsellMsg,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[CheckoutRoutes] POST /api/confirm-booking error: ${msg}`);
      res.status(500).json({ error: `Booking confirmation failed: ${msg}` });
    }
  });

  return router;
}

export const checkoutRouter = createCheckoutRouter();
