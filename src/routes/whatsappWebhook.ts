// src/routes/whatsappWebhook.ts
import { Router, type Request, type Response } from "express";
import {
  extractMetaInboundMessages,
  isMetaWhatsAppConfigured,
  showMetaTyping,
  trySendMetaWhatsAppMessage,
  validateMetaWebhookSignature,
  verifyMetaWebhookChallenge,
} from "../config/metaWhatsapp.js";
import {
  buildTwimlReply,
  isTwilioConfigured,
  normalizeWhatsAppNumber,
  trySendWhatsAppMessage,
  validateTwilioWebhookRequest,
  type SendWhatsAppResult,
} from "../config/twilio.js";
import { getActiveWhatsAppProvider } from "../config/whatsapp.js";
import {
  handleIncomingUserMessage,
  type OrchestratorResult,
} from "../services/conversationOrchestrator.js";
import { GeminiLimitError } from "../services/geminiFallback.js";
import { createMessageInbox, type MessageInbox } from "../services/messageInbox.js";

export interface WhatsAppWebhookDeps {
  handleMessage: (
    phoneNumber: string,
    message: string,
    isOutdated?: () => Promise<boolean>
  ) => Promise<OrchestratorResult>;
  inbox: MessageInbox;
  showTyping?: (messageId: string) => Promise<void>;
  sendOutbound: (to: string, body: string) => Promise<SendWhatsAppResult>;
  sendMetaOutbound?: (to: string, body: string) => Promise<SendWhatsAppResult>;
  validateRequest: (req: Request) => boolean;
  validateMetaSignature?: (
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined
  ) => boolean;
  isTwilioConfigured: () => boolean;
  isMetaConfigured?: () => boolean;
}

const defaultDeps: WhatsAppWebhookDeps = {
  handleMessage: (phoneNumber, message, isOutdated) =>
    handleIncomingUserMessage(phoneNumber, message, undefined, isOutdated),
  inbox: createMessageInbox(),
  showTyping: showMetaTyping,
  sendOutbound: trySendWhatsAppMessage,
  sendMetaOutbound: trySendMetaWhatsAppMessage,
  validateRequest: validateTwilioWebhookRequest,
  validateMetaSignature: (rawBody, sig) =>
    validateMetaWebhookSignature(rawBody, sig),
  isTwilioConfigured,
  isMetaConfigured: isMetaWhatsAppConfigured,
};

const MESSAGE_DEDUP_TTL_MS = 5 * 60 * 1000;
const TYPING_REFRESH_MS = 20_000; // WhatsApp hides "typing…" after 25 seconds

function maskPhone(phone: string): string {
  if (phone.length <= 6) return "***";
  return `${phone.slice(0, phone.length - 4).replace(/\d/g, "*")}${phone.slice(-4)}`;
}

function shouldAwaitBeforeAck(): boolean {
  const explicit = process.env.WHATSAPP_AWAIT_BEFORE_ACK?.trim().toLowerCase();
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  // On Vercel / Lambda serverless, un-awaited background tasks get frozen once res.send() completes
  return Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

function shouldUseAsyncMode(req: Request, deps: WhatsAppWebhookDeps): boolean {
  if (shouldAwaitBeforeAck()) {
    return false;
  }

  const queryMode =
    typeof req.query.mode === "string" ? req.query.mode.toLowerCase() : "";
  if (queryMode === "sync") return false;
  if (queryMode === "async") return true;

  if (
    req.accepts(["json", "xml"]) === "json" &&
    req.header("accept")?.includes("application/json")
  ) {
    return false;
  }

  const envMode = process.env.WHATSAPP_REPLY_MODE?.trim().toLowerCase();
  if (envMode === "sync") return false;
  if (envMode === "async") return deps.isTwilioConfigured();

  // Default: async fast-ack (<1.5s) when Twilio REST outbound is configured; sync otherwise
  return deps.isTwilioConfigured();
}

function wantsJsonResponse(req: Request): boolean {
  const accept = req.header("accept") ?? "";
  return accept.includes("application/json");
}

function buildFallbackErrorReply(userBody: string, err: unknown): string {
  const isArabic = /[\u0600-\u06FF]/.test(userBody);
  if (err instanceof GeminiLimitError) {
    if (err.daily) {
      return isArabic
        ? "عذراً، وصلت إلى الحد الأقصى من الرسائل اليوم. حاول مرة أخرى لاحقاً."
        : "Sorry, I have answered as many messages as I can today. Please try again later.";
    }
    return isArabic
      ? "عذراً، أنا مشغول الآن. انتظر دقيقة ثم أرسل رسالتك مرة أخرى."
      : "Sorry, I am busy right now. Wait a minute, then send your message again.";
  }
  return isArabic
    ? "عذراً، حدث خطأ مؤقت أثناء معالجة طلبك. يرجى المحاولة مرة أخرى بعد لحظات."
    : "Sorry, I hit a temporary hiccup while processing your request. Please try again in a moment.";
}

function buildVoiceNoteUnsupportedReply(userBody: string): string {
  const isArabic = /[\u0600-\u06FF]/.test(userBody);
  return isArabic
    ? "أقرأ الرسائل النصية فقط حالياً. اكتب طلبك من فضلك."
    : "I can read text messages only for now. Please type your request.\n\nأقرأ الرسائل النصية فقط حالياً. اكتب طلبك من فضلك.";
}

function isMetaWebhookPayload(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { object?: unknown }).object === "whatsapp_business_account"
  );
}

export function createWhatsAppWebhookRouter(
  deps: WhatsAppWebhookDeps = defaultDeps
): Router {
  const router = Router();
  const seenMetaMessageIds = new Map<string, number>();

  const sendMetaReply = deps.sendMetaOutbound ?? deps.sendOutbound;
  const checkMetaSignature =
    deps.validateMetaSignature ??
    ((rawBody, sig) => validateMetaWebhookSignature(rawBody, sig));
  const checkMetaConfigured =
    deps.isMetaConfigured ?? isMetaWhatsAppConfigured;

  function isDuplicateMetaMessage(messageId: string): boolean {
    const now = Date.now();
    for (const [id, ts] of seenMetaMessageIds.entries()) {
      if (now - ts > MESSAGE_DEDUP_TTL_MS) {
        seenMetaMessageIds.delete(id);
      }
    }
    if (seenMetaMessageIds.has(messageId)) {
      return true;
    }
    seenMetaMessageIds.set(messageId, now);
    return false;
  }

  /**
   * Handles both:
   * 1. Meta WhatsApp Cloud API verification challenge (?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...)
   * 2. Health/readiness probe when called without hub.* query params
   */
  router.get("/webhook/whatsapp", (req: Request, res: Response) => {
    const verification = verifyMetaWebhookChallenge(req.query);
    if (verification.matched) {
      if (verification.valid && verification.challenge) {
        console.info("[WhatsAppWebhook] Meta webhook verification succeeded.");
        res.status(200).type("text/plain").send(verification.challenge);
        return;
      }
      console.warn(
        "[WhatsAppWebhook] Meta webhook verification failed (invalid hub.verify_token)."
      );
      res.status(403).send("Forbidden");
      return;
    }

    res.status(200).json({
      ok: true,
      service: "whatsapp-webhook",
      activeProvider: getActiveWhatsAppProvider(),
      metaConfigured: checkMetaConfigured(),
      twilioConfigured: deps.isTwilioConfigured(),
      replyMode:
        process.env.WHATSAPP_REPLY_MODE?.trim() ||
        (deps.isTwilioConfigured() ? "async" : "sync"),
    });
  });

  router.post("/webhook/whatsapp", async (req: Request, res: Response) => {
    const receivedAt = Date.now();

    // -----------------------------------------------------------------------
    // Branch A: Meta WhatsApp Cloud API JSON Webhook
    // -----------------------------------------------------------------------
    if (isMetaWebhookPayload(req.body)) {
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
      const sigHeader = req.header("x-hub-signature-256");

      if (!checkMetaSignature(rawBody, sigHeader)) {
        console.warn(
          "[WhatsAppWebhook] Rejected Meta webhook with invalid X-Hub-Signature-256."
        );
        res.status(403).json({ error: "Invalid Meta webhook signature." });
        return;
      }

      const inboundMessages = extractMetaInboundMessages(req.body);

      if (inboundMessages.length === 0) {
        res.status(200).json({ ok: true, received: 0 });
        return;
      }

      const uniqueMessages = inboundMessages.filter((msg) => {
        if (isDuplicateMetaMessage(msg.messageId)) {
          console.info(
            `[WhatsAppWebhook] Skipping duplicate Meta messageId=${msg.messageId}`
          );
          return false;
        }
        return true;
      });

      const processAllMetaMessages = async () => {
        await Promise.all(
          uniqueMessages.map(async (msg) => {
            if (!(await deps.inbox.markReceived(msg.messageId))) {
              console.info(
                `[WhatsAppWebhook] Skipping resent Meta messageId=${msg.messageId}`
              );
              return;
            }

            void deps.showTyping?.(msg.messageId);
            const typingTimer = setInterval(
              () => void deps.showTyping?.(msg.messageId),
              TYPING_REFRESH_MS
            );
            try {
              if (msg.type !== "text" || !msg.textBody) {
                const reply = buildVoiceNoteUnsupportedReply("");
                await sendMetaReply(msg.from, reply);
                return;
              }

              console.info(
                `[WhatsAppWebhook] Meta processing id=${msg.messageId} from=${maskPhone(msg.from)} chars=${msg.textBody.length}`
              );
              await deps.inbox.answerOnce(msg.from, msg.textBody, async (text, isOutdated) => {
                const result = await deps.handleMessage(msg.from, text, isOutdated);
                if (result.outdated) return false;
                const delivery = await sendMetaReply(msg.from, result.reply);
                console.info(
                  `[WhatsAppWebhook] Meta completed id=${msg.messageId} agent=${result.routedAgent} totalLatencyMs=${Date.now() - receivedAt} delivered=${delivery.sent}`
                );
                return true;
              });
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.error(
                `[WhatsAppWebhook] Meta processing failed id=${msg.messageId}: ${errMsg}`
              );
              await sendMetaReply(msg.from, buildFallbackErrorReply(msg.textBody, err));
            } finally {
              clearInterval(typingTimer);
            }
          })
        );
      };

      // On Vercel serverless, finish processing & sending the Meta reply BEFORE returning 200
      // so the serverless runtime never freezes the outbound request mid-flight.
      if (shouldAwaitBeforeAck()) {
        await processAllMetaMessages();
        console.info(
          `[WhatsAppWebhook] Meta serverless completed count=${uniqueMessages.length} totalLatencyMs=${Date.now() - receivedAt}`
        );
        res.status(200).json({ ok: true, received: uniqueMessages.length });
        return;
      }

      // On persistent servers (Render / local Node), ack immediately (< 5s) and process async
      res.status(200).json({ ok: true, received: inboundMessages.length });
      const ackLatencyMs = Date.now() - receivedAt;
      console.info(
        `[WhatsAppWebhook] Meta inbound count=${inboundMessages.length} ackLatencyMs=${ackLatencyMs}`
      );
      void processAllMetaMessages();
      return;
    }

    // -----------------------------------------------------------------------
    // Branch B: Twilio WhatsApp Sandbox Webhook (form-urlencoded / JSON test)
    // -----------------------------------------------------------------------
    if (!deps.validateRequest(req)) {
      console.warn(
        "[WhatsAppWebhook] Rejected request with invalid Twilio signature."
      );
      res.status(403).json({ error: "Invalid Twilio webhook signature." });
      return;
    }

    const bodyObj = (req.body ?? {}) as Record<string, unknown>;
    const rawFrom = String(bodyObj.From ?? bodyObj.from ?? "").trim();
    const rawBody = String(bodyObj.Body ?? bodyObj.body ?? "").trim();
    const messageSid = String(
      bodyObj.MessageSid ?? bodyObj.SmsMessageSid ?? "local"
    );
    const numMedia = Number(bodyObj.NumMedia ?? 0);

    if (!rawFrom) {
      res.status(400).json({ error: "Missing 'From' WhatsApp phone number." });
      return;
    }

    const from = normalizeWhatsAppNumber(rawFrom);

    // Scope cut (Round 1): Text-only (no voice notes / media attachments)
    if (!rawBody && numMedia > 0) {
      const reply = buildVoiceNoteUnsupportedReply(rawBody);
      if (wantsJsonResponse(req)) {
        res.status(200).json({ ok: true, reply, routedAgent: "search_agent" });
        return;
      }
      res.type("text/xml").status(200).send(buildTwimlReply(reply));
      return;
    }

    if (!rawBody) {
      const reply =
        "Hi! Tell me where you'd like to fly (e.g., 'Dubai to London tomorrow with 1 bag' or 'ابي رحلة من دبي للندن بكرة مع شنطة').";
      if (wantsJsonResponse(req)) {
        res.status(200).json({ ok: true, reply });
        return;
      }
      res.type("text/xml").status(200).send(buildTwimlReply(reply));
      return;
    }

    const asyncMode = shouldUseAsyncMode(req, deps);

    console.info(
      `[WhatsAppWebhook] Inbound sid=${messageSid} from=${maskPhone(from)} mode=${asyncMode ? "async" : "sync"} chars=${rawBody.length}`
    );

    if (asyncMode) {
      const sendAckText =
        process.env.WHATSAPP_SEND_ACK_MESSAGE?.trim().toLowerCase() === "true";
      const ackReply = sendAckText
        ? /[\u0600-\u06FF]/.test(rawBody)
          ? "✈️ تم استلام رسالتك، جاري المراجعة..."
          : "✈️ Got it! Checking live details for you..."
        : undefined;

      res.type("text/xml").status(200).send(buildTwimlReply(ackReply));
      const ackLatencyMs = Date.now() - receivedAt;
      console.info(
        `[WhatsAppWebhook] Ack sent sid=${messageSid} ackLatencyMs=${ackLatencyMs}`
      );

      void (async () => {
        try {
          const result = await deps.handleMessage(from, rawBody);
          const delivery = await deps.sendOutbound(from, result.reply);
          console.info(
            `[WhatsAppWebhook] Completed sid=${messageSid} agent=${result.routedAgent} totalLatencyMs=${Date.now() - receivedAt} delivered=${delivery.sent}`
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[WhatsAppWebhook] Async processing failed sid=${messageSid}: ${msg}`
          );
          await deps.sendOutbound(from, buildFallbackErrorReply(rawBody, err));
        }
      })();
      return;
    }

    try {
      const result = await deps.handleMessage(from, rawBody);
      const totalLatencyMs = Date.now() - receivedAt;

      console.info(
        `[WhatsAppWebhook] Sync completed sid=${messageSid} agent=${result.routedAgent} totalLatencyMs=${totalLatencyMs}`
      );

      if (wantsJsonResponse(req)) {
        res.status(200).json({
          ok: true,
          reply: result.reply,
          routedAgent: result.routedAgent,
          activeCheckoutSessionId: result.session.activeCheckoutSessionId,
          latencyMs: totalLatencyMs,
        });
        return;
      }

      res.type("text/xml").status(200).send(buildTwimlReply(result.reply));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[WhatsAppWebhook] Sync processing failed sid=${messageSid}: ${msg}`
      );
      const fallback = buildFallbackErrorReply(rawBody, err);

      if (wantsJsonResponse(req)) {
        res.status(500).json({ ok: false, error: msg, reply: fallback });
        return;
      }
      res.type("text/xml").status(200).send(buildTwimlReply(fallback));
    }
  });

  return router;
}

export const whatsappWebhookRouter = createWhatsAppWebhookRouter();
