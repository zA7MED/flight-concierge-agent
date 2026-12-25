// src/config/whatsapp.ts
import {
  isMetaWhatsAppConfigured,
  trySendMetaWhatsAppMessage,
} from "./metaWhatsapp.js";
import {
  isTwilioConfigured,
  normalizeWhatsAppNumber,
  trySendWhatsAppMessage,
  type SendWhatsAppResult,
} from "./twilio.js";

export type ActiveWhatsAppProvider = "meta" | "twilio" | "none";

/**
 * Returns which outbound WhatsApp provider is currently active.
 * Respects optional WHATSAPP_PROVIDER=meta|twilio override; otherwise prefers Meta when configured, then Twilio.
 */
export function getActiveWhatsAppProvider(): ActiveWhatsAppProvider {
  const preferred = process.env.WHATSAPP_PROVIDER?.trim().toLowerCase();
  if (preferred === "meta") {
    return isMetaWhatsAppConfigured() ? "meta" : "none";
  }
  if (preferred === "twilio") {
    return isTwilioConfigured() ? "twilio" : "none";
  }

  if (isMetaWhatsAppConfigured()) {
    return "meta";
  }
  if (isTwilioConfigured()) {
    return "twilio";
  }
  return "none";
}

/**
 * Unified non-throwing outbound WhatsApp sender supporting both Meta Cloud API and Twilio Sandbox.
 */
export async function sendWhatsAppNotification(
  to: string,
  body: string
): Promise<SendWhatsAppResult> {
  const provider = getActiveWhatsAppProvider();
  if (provider === "meta") {
    return trySendMetaWhatsAppMessage(to, body);
  }
  if (provider === "twilio") {
    return trySendWhatsAppMessage(to, body);
  }
  return {
    sent: false,
    to: normalizeWhatsAppNumber(to),
    skippedReason:
      "Neither Meta WhatsApp Cloud API nor Twilio credentials are configured.",
  };
}
