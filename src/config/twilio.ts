// src/config/twilio.ts
import type { Request } from "express";
import twilio from "twilio";
import { isPublicDeployment } from "./environment.js";
import { isWebChatId } from "./webChat.js";

const DEFAULT_SANDBOX_FROM = "whatsapp:+14155238886";

let twilioClientInstance: twilio.Twilio | null = null;

/**
 * Ensures a phone number is formatted for Twilio WhatsApp (whatsapp:+E164).
 */
export function normalizeWhatsAppNumber(phoneNumber: string): string {
  const trimmed = phoneNumber.trim();
  if (!trimmed || isWebChatId(trimmed)) {
    return trimmed;
  }
  if (/^whatsapp:/i.test(trimmed)) {
    const rest = trimmed.replace(/^whatsapp:/i, "").trim();
    return `whatsapp:${rest.startsWith("+") ? rest : `+${rest}`}`;
  }
  return `whatsapp:${trimmed.startsWith("+") ? trimmed : `+${trimmed}`}`;
}

/**
 * Strips the 'whatsapp:' prefix and guarantees E.164 format (+...) for Duffel API.
 */
export function toE164PhoneNumber(phoneNumber: string): string {
  const cleaned = phoneNumber.trim().replace(/^whatsapp:/i, "").replace(/\s+/g, "");
  // The web chat has no phone number and only makes test bookings
  if (!cleaned || isWebChatId(cleaned)) {
    return "+971500000000";
  }
  return cleaned.startsWith("+") ? cleaned : `+${cleaned}`;
}

/**
 * Returns true when Twilio credentials are present in the environment.
 */
export function isTwilioConfigured(): boolean {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  return Boolean(sid && token);
}

/**
 * Returns the configured Twilio WhatsApp sender number (defaults to Twilio Sandbox).
 */
export function getTwilioFromNumber(): string {
  const raw = process.env.TWILIO_WHATSAPP_NUMBER?.trim() || DEFAULT_SANDBOX_FROM;
  return normalizeWhatsAppNumber(raw);
}

/**
 * Returns a singleton Twilio REST client configured from environment variables.
 */
export function getTwilioClient(): twilio.Twilio {
  if (twilioClientInstance) {
    return twilioClientInstance;
  }

  const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();

  if (!accountSid || !authToken) {
    throw new Error(
      "Missing TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN in environment."
    );
  }

  twilioClientInstance = twilio(accountSid, authToken);
  return twilioClientInstance;
}

export interface SendWhatsAppResult {
  sent: boolean;
  messageSid?: string;
  to: string;
  error?: string;
  skippedReason?: string;
}

/**
 * Sends a proactive or async outbound WhatsApp message via Twilio REST API.
 * Throws if Twilio credentials are missing or the API call fails.
 */
export async function sendWhatsAppMessage(
  to: string,
  body: string
): Promise<{ messageSid: string; to: string }> {
  const client = getTwilioClient();
  const normalizedTo = normalizeWhatsAppNumber(to);
  const from = getTwilioFromNumber();

  const message = await client.messages.create({
    from,
    to: normalizedTo,
    body,
  });

  return {
    messageSid: message.sid,
    to: normalizedTo,
  };
}

/**
 * Non-throwing wrapper for sending WhatsApp notifications (e.g., post-PNR confirmation).
 * Guarantees booking issuance never fails if Twilio is unconfigured in local sandbox tests.
 */
export async function trySendWhatsAppMessage(
  to: string,
  body: string
): Promise<SendWhatsAppResult> {
  const normalizedTo = normalizeWhatsAppNumber(to);
  if (!isTwilioConfigured()) {
    return {
      sent: false,
      to: normalizedTo,
      skippedReason: "Twilio credentials not configured in environment.",
    };
  }

  try {
    const result = await sendWhatsAppMessage(normalizedTo, body);
    return {
      sent: true,
      messageSid: result.messageSid,
      to: result.to,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[Twilio] Failed to send WhatsApp message to ${normalizedTo}: ${error}`);
    return {
      sent: false,
      to: normalizedTo,
      error,
    };
  }
}

/**
 * Generates an XML TwiML MessagingResponse payload for Twilio WhatsApp webhooks.
 */
export function buildTwimlReply(message?: string): string {
  const response = new twilio.twiml.MessagingResponse();
  if (message && message.trim().length > 0) {
    response.message(message);
  }
  return response.toString();
}

/**
 * Validates Twilio's X-Twilio-Signature header, so nobody can send messages as someone
 * else's phone number. Only local development may skip this check.
 * Respects reverse-proxy headers (X-Forwarded-Proto / Host) used by Render.
 */
export function validateTwilioWebhookRequest(req: Request): boolean {
  const enabled = process.env.TWILIO_VALIDATE_SIGNATURE?.trim().toLowerCase() === "true";
  if (!enabled && !isPublicDeployment()) {
    return true;
  }

  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  if (!authToken) {
    console.warn(
      "[Twilio] Rejected a message: TWILIO_AUTH_TOKEN is needed to check its signature."
    );
    return false;
  }

  const signature = req.header("x-twilio-signature") || "";
  if (!signature) {
    return false;
  }

  const configuredBaseUrl = process.env.BASE_URL?.trim().replace(/\/+$/, "");
  const proto =
    (req.header("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
  const host = req.header("x-forwarded-host") || req.header("host") || "";
  const url = configuredBaseUrl
    ? `${configuredBaseUrl}${req.originalUrl}`
    : `${proto}://${host}${req.originalUrl}`;

  const params: Record<string, string> = {};
  if (req.body && typeof req.body === "object") {
    for (const [k, v] of Object.entries(req.body as Record<string, unknown>)) {
      if (typeof v === "string") {
        params[k] = v;
      }
    }
  }

  return twilio.validateRequest(authToken, signature, url, params);
}
