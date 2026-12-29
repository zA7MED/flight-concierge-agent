// src/routes/chatRoutes.ts
// The web chat page: the same agents as WhatsApp, for people without access to the test number.
import path from "node:path";
import { Router, type NextFunction, type Request, type Response } from "express";
import { runDisruptionAgent } from "../agents/disruptionAgent.js";
import { getBookedOrdersByPhone, getOrCreateSession } from "../config/supabase.js";
import { createWebChatId, isWebChatEnabled, isWebChatId } from "../config/webChat.js";
import { handleIncomingUserMessage } from "../services/conversationOrchestrator.js";
import { GeminiLimitError } from "../services/geminiFallback.js";
import {
  allowWebChatMessage,
  deleteWebChat,
  loadWebChatMessages,
  type WebChatMessage,
} from "../services/webChatStore.js";
import type { BookedOrder } from "../types.js";

const MAX_MESSAGE_LENGTH = 500;
const DEMO_DELAY_MINUTES = 180;
const COOKIE = "najm_chat";
const COOKIE_OPTIONS = { httpOnly: true, sameSite: "lax", path: "/api/chat" } as const;
const COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export interface ChatRouteDeps {
  isEnabled: () => boolean;
  /** False when too many messages were sent. */
  allowMessage: (chatId: string, address: string) => Promise<boolean>;
  handleMessage: (chatId: string, text: string) => Promise<{ reply: string }>;
  loadMessages: (chatId: string, afterId: number) => Promise<WebChatMessage[]>;
  getOrders: (chatId: string) => Promise<BookedOrder[]>;
  /** Tells Agent 3 that the flight is late. False when this alert was already sent. */
  delayFlight: (chatId: string, orderId: string) => Promise<boolean>;
  deleteChat: (chatId: string) => Promise<void>;
}

const defaultDeps: ChatRouteDeps = {
  isEnabled: isWebChatEnabled,
  allowMessage: allowWebChatMessage,
  handleMessage: (chatId, text) => handleIncomingUserMessage(chatId, text),
  loadMessages: loadWebChatMessages,
  getOrders: getBookedOrdersByPhone,
  delayFlight: async (chatId, orderId) => {
    const { language } = await getOrCreateSession(chatId);
    const result = await runDisruptionAgent({
      orderId,
      phoneNumber: chatId,
      status: "DELAYED",
      delayMinutes: DEMO_DELAY_MINUTES,
      passengerCount: 1,
      language,
    });
    return result.whatsappAlert?.sent ?? false;
  },
  deleteChat: deleteWebChat,
};

/** The chat ID is a secret, so it lives in a cookie that page scripts cannot read. */
function readChatId(req: Request): string | null {
  const value = req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{32})(?:;|$)`));
  const chatId = value ? `web:${value[1]}` : "";
  return isWebChatId(chatId) ? chatId : null;
}

function readAfterId(value: unknown): number {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

export function createChatRouter(deps: ChatRouteDeps = defaultDeps): Router {
  const router = Router();

  router.get(["/", "/chat"], (_req: Request, res: Response) => {
    res.sendFile(path.resolve(__dirname, "../../public/chat.html"));
  });

  router.use("/api/chat", (_req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "no-store");
    if (deps.isEnabled()) next();
    else res.status(503).json({ error: "unavailable" });
  });

  const run =
    (action: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response) => {
      action(req, res).catch((err) => {
        console.error(`[WebChat] ${err instanceof Error ? err.message : String(err)}`);
        if (err instanceof GeminiLimitError) {
          res.status(503).json({ error: err.daily ? "daily_limit" : "busy" });
          return;
        }
        res.status(500).json({ error: "failed" });
      });
    };

  /** The next booked flight, which the demo button can delay. */
  const findUpcomingOrder = async (chatId: string): Promise<BookedOrder | null> => {
    const today = new Date().toISOString().slice(0, 10);
    const orders = await deps.getOrders(chatId);
    return (
      orders.find((o) => o.status === "confirmed" && o.flight.departureTime.slice(0, 10) > today) ??
      null
    );
  };

  const buildResponse = async (chatId: string, messages: WebChatMessage[]) => ({
    messages,
    canDelayFlight: Boolean(await findUpcomingOrder(chatId).catch(() => null)),
  });

  /** Messages the page does not have yet, e.g. a booking confirmation or a delay alert. */
  router.get(
    "/api/chat",
    run(async (req, res) => {
      const chatId = readChatId(req);
      if (!chatId) return res.json({ messages: [], canDelayFlight: false });
      const messages = await deps.loadMessages(chatId, readAfterId(req.query.after));
      res.json(await buildResponse(chatId, messages));
    })
  );

  router.post(
    "/api/chat",
    run(async (req, res) => {
      const body = (req.body ?? {}) as { text?: unknown; after?: unknown };
      const text = typeof body.text === "string" ? body.text.replaceAll("\0", "").trim() : "";
      if (!text || text.length > MAX_MESSAGE_LENGTH) {
        return res.status(400).json({ error: "bad_message" });
      }

      const chatId = readChatId(req) ?? createWebChatId();
      if (!(await deps.allowMessage(chatId, req.ip ?? ""))) {
        return res.status(429).json({ error: "too_many" });
      }
      res.cookie(COOKIE, chatId.slice("web:".length), {
        ...COOKIE_OPTIONS,
        secure: req.secure,
        maxAge: COOKIE_MAX_AGE_MS,
      });

      const reply = (await deps.handleMessage(chatId, text)).reply.trim();
      const afterId = readAfterId(body.after);
      const messages = (await deps.loadMessages(chatId, afterId)).filter((m) => m.from === "najm");
      // Reminders are added to the reply but not saved, so show the full reply
      const saved = [...messages].reverse().find((m) => reply.startsWith(m.text));
      if (saved) saved.text = reply;
      else messages.push({ id: messages.at(-1)?.id ?? afterId, from: "najm", text: reply });
      res.json(await buildResponse(chatId, messages));
    })
  );

  /** Demo button: Agent 3 sends its alert into this chat. */
  router.post(
    "/api/chat/delay",
    run(async (req, res) => {
      const chatId = readChatId(req);
      const order = chatId ? await findUpcomingOrder(chatId) : null;
      if (!chatId || !order) return res.status(404).json({ error: "no_booking" });
      if (!(await deps.allowMessage(chatId, req.ip ?? ""))) {
        return res.status(429).json({ error: "too_many" });
      }
      if (!(await deps.delayFlight(chatId, order.id))) {
        return res.status(409).json({ error: "already_delayed" });
      }
      const messages = await deps.loadMessages(chatId, readAfterId(req.body?.after));
      res.json(await buildResponse(chatId, messages));
    })
  );

  router.post(
    "/api/chat/delete",
    run(async (req, res) => {
      const chatId = readChatId(req);
      if (chatId) await deps.deleteChat(chatId);
      res.clearCookie(COOKIE, COOKIE_OPTIONS);
      res.json({ ok: true });
    })
  );

  return router;
}

export const chatRouter = createChatRouter();
