// src/config/metaWhatsapp.ts
import crypto from "node:crypto";
import type { Request } from "express";
import { isPublicDeployment } from "./environment.js";
import { normalizeWhatsAppNumber, type SendWhatsAppResult } from "./twilio.js";

const DEFAULT_GRAPH_API_VERSION = "v22.0";

export interface MetaInboundMessage {
  messageId: string;
  from: string; // Normalized to "whatsapp:+<digits>" for unified Supabase keys
  rawWaId: string;
  type: string;
  textBody: string;
  profileName?: string;
}

/**
 * Returns true when Meta WhatsApp Cloud API credentials are configured.
 */
export function isMetaWhatsAppConfigured(): boolean {
  const token = process.env.META_WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = process.env.META_WHATSAPP_PHONE_NUMBER_ID?.trim();
  return Boolean(token && phoneNumberId);
}

/**
 * Converts "whatsapp:+201012345678" or "+201012345678" into Meta Graph API's
 * digits-only recipient format ("201012345678").
 */
export function toMetaWaId(phoneNumber: string): string {
  return phoneNumber.replace(/^whatsapp:/i, "").replace(/[^\d]/g, "");
}

/**
 * Verifies Meta's GET /webhook/whatsapp subscription handshake.
 */
export function verifyMetaWebhookChallenge(query: Request["query"]): {
  matched: boolean;
  valid: boolean;
  challenge?: string;
} {
  const mode = typeof query["hub.mode"] === "string" ? query["hub.mode"] : "";
  const token =
    typeof query["hub.verify_token"] === "string" ? query["hub.verify_token"] : "";
  const challenge =
    typeof query["hub.challenge"] === "string" ? query["hub.challenge"] : "";

  if (!mode && !token && !challenge) {
    return { matched: false, valid: false };
  }

  const expectedToken = process.env.META_WHATSAPP_VERIFY_TOKEN?.trim() || "";
  if (mode !== "subscribe" || !expectedToken || !challenge) {
    return { matched: true, valid: false };
  }

  const a = Buffer.from(token);
  const b = Buffer.from(expectedToken);
  const tokensMatch =
    a.length === b.length && crypto.timingSafeEqual(a, b);

  return {
    matched: true,
    valid: tokensMatch,
    ...(tokensMatch ? { challenge } : {}),
  };
}

/**
 * Validates Meta's X-Hub-Signature-256 header when META_WHATSAPP_APP_SECRET is set.
 * Returns true if META_WHATSAPP_APP_SECRET is unset (dev convenience) or signature matches.
 */
export function validateMetaWebhookSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  appSecretOverride?: string
): boolean {
  const appSecret =
    appSecretOverride ?? process.env.META_WHATSAPP_APP_SECRET?.trim() ?? "";
  if (!appSecret) {
    if (isPublicDeployment()) {
      console.warn(
        "[MetaWhatsApp] META_WHATSAPP_APP_SECRET is not set, so forged messages cannot be detected."
      );
    }
    return true;
  }

  if (!rawBody || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const expectedHex = crypto
    .createHmac("sha256", appSecret)
    .update(rawBody)
    .digest("hex");
  const receivedHex = signatureHeader.slice("sha256=".length).trim();

  const expectedBuf = Buffer.from(expectedHex, "utf8");
  const receivedBuf = Buffer.from(receivedHex, "utf8");
  return (
    expectedBuf.length === receivedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, receivedBuf)
  );
}

/**
 * Extracts inbound user messages from a Meta WhatsApp Cloud API webhook payload.
 * Status-only callbacks (sent/delivered/read) return an empty array.
 */
export function extractMetaInboundMessages(
  payload: unknown
): MetaInboundMessage[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }

  const root = payload as {
    object?: string;
    entry?: Array<{
      changes?: Array<{
        field?: string;
        value?: {
          contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
          messages?: Array<{
            id?: string;
            from?: string;
            type?: string;
            text?: { body?: string };
          }>;
        };
      }>;
    }>;
  };

  if (root.object !== "whatsapp_business_account" || !Array.isArray(root.entry)) {
    return [];
  }

  const results: MetaInboundMessage[] = [];

  for (const entry of root.entry) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value || !Array.isArray(value.messages)) {
        continue;
      }

      const nameByWaId = new Map<string, string>();
      for (const contact of value.contacts ?? []) {
        if (contact.wa_id && contact.profile?.name) {
          nameByWaId.set(contact.wa_id, contact.profile.name);
        }
      }

      for (const msg of value.messages) {
        if (!msg.from || !msg.id) {
          continue;
        }
        const rawWaId = msg.from.replace(/[^\d]/g, "");
        if (!rawWaId) {
          continue;
        }

        results.push({
          messageId: msg.id,
          from: normalizeWhatsAppNumber(`+${rawWaId}`),
          rawWaId,
          type: msg.type ?? "unknown",
          textBody: msg.type === "text" ? (msg.text?.body ?? "").trim() : "",
          profileName: nameByWaId.get(rawWaId),
        });
      }
    }
  }

  return results;
}

/**
 * Sends an outbound WhatsApp text message via Meta WhatsApp Cloud API.
 */
export async function sendMetaWhatsAppMessage(
  to: string,
  body: string
): Promise<{ messageId: string; to: string }> {
  const accessToken = process.env.META_WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = process.env.META_WHATSAPP_PHONE_NUMBER_ID?.trim();
  const version =
    process.env.META_GRAPH_API_VERSION?.trim() || DEFAULT_GRAPH_API_VERSION;

  if (!accessToken || !phoneNumberId) {
    throw new Error(
      "Missing META_WHATSAPP_ACCESS_TOKEN or META_WHATSAPP_PHONE_NUMBER_ID in environment."
    );
  }

  const recipientWaId = toMetaWaId(to);
  if (!recipientWaId) {
    throw new Error(`Invalid recipient WhatsApp number: ${to}`);
  }

  const url = `https://graph.facebook.com/${version}/${encodeURIComponent(
    phoneNumberId
  )}/messages`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: recipientWaId,
      type: "text",
      text: {
        preview_url: true,
        body,
      },
    }),
  });

  const responseText = await response.text();
  if (!response.ok) {
    throw new Error(
      `Meta WhatsApp API error (${response.status}): ${responseText.slice(0, 300)}`
    );
  }

  let parsed: { messages?: Array<{ id?: string }> } = {};
  try {
    parsed = JSON.parse(responseText) as { messages?: Array<{ id?: string }> };
  } catch {
    // Non-JSON response unlikely, fallback cleanly
  }

  return {
    messageId: parsed.messages?.[0]?.id ?? "meta_sent",
    to: normalizeWhatsAppNumber(`+${recipientWaId}`),
  };
}

/**
 * Marks a message as read and shows "typing…" in the traveler's chat. WhatsApp hides it when
 * the reply arrives or after 25 seconds. Never throws: the reply matters more.
 */
export async function showMetaTyping(messageId: string): Promise<void> {
  const accessToken = process.env.META_WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = process.env.META_WHATSAPP_PHONE_NUMBER_ID?.trim();
  const version =
    process.env.META_GRAPH_API_VERSION?.trim() || DEFAULT_GRAPH_API_VERSION;
  if (!accessToken || !phoneNumberId) return;

  try {
    const response = await fetch(
      `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          status: "read",
          message_id: messageId,
          typing_indicator: { type: "text" },
        }),
      }
    );
    if (!response.ok) {
      console.warn(
        `[MetaWhatsApp] Typing indicator refused (${response.status}): ${(await response.text()).slice(0, 200)}`
      );
    }
  } catch (err) {
    console.warn(
      `[MetaWhatsApp] Typing indicator failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Non-throwing wrapper for sending Meta WhatsApp messages.
 */
export async function trySendMetaWhatsAppMessage(
  to: string,
  body: string
): Promise<SendWhatsAppResult> {
  const normalizedTo = normalizeWhatsAppNumber(to);
  if (!isMetaWhatsAppConfigured()) {
    return {
      sent: false,
      to: normalizedTo,
      skippedReason: "Meta WhatsApp Cloud API credentials not configured.",
    };
  }

  try {
    const result = await sendMetaWhatsAppMessage(normalizedTo, body);
    return {
      sent: true,
      messageSid: result.messageId,
      to: result.to,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(
      `[MetaWhatsApp] Failed to send WhatsApp message to ${normalizedTo}: ${error}`
    );
    return {
      sent: false,
      to: normalizedTo,
      error,
    };
  }
}
