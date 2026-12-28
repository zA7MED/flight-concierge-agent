// src/server.ts
import "dotenv/config";
import path from "node:path";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { isMetaWhatsAppConfigured } from "./config/metaWhatsapp.js";
import { isTwilioConfigured } from "./config/twilio.js";
import { getActiveWhatsAppProvider } from "./config/whatsapp.js";
import { chatRouter, createChatRouter, type ChatRouteDeps } from "./routes/chatRoutes.js";
import {
  checkoutRouter,
  createCheckoutRouter,
  type CheckoutRouteDeps,
} from "./routes/checkoutRoutes.js";
import { disruptionRouter } from "./routes/disruptionRoutes.js";
import {
  createWhatsAppWebhookRouter,
  whatsappWebhookRouter,
  type WhatsAppWebhookDeps,
} from "./routes/whatsappWebhook.js";

const PUBLIC_DIR = path.resolve(__dirname, "../public");

export interface CreateAppOptions {
  whatsappDeps?: WhatsAppWebhookDeps;
  checkoutDeps?: CheckoutRouteDeps;
  chatDeps?: ChatRouteDeps;
}

/** A simple text page in the colors of the logo. */
function renderTextPage(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#A900C7">
<title>${title} | Najm</title>
<style>
body { margin: 0; background: #f8f4fb; color: #1f0a33; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; line-height: 1.6; }
header { background: linear-gradient(180deg, #a900c7 0%, #52009e 100%); color: #fff; padding: 28px 16px; }
header > div, main { max-width: 680px; margin: 0 auto; }
header h1 { margin: 4px 0 0; font-size: 28px; line-height: 1.2; }
main { padding: 12px 16px 40px; }
h2 { color: #52009e; font-size: 20px; margin: 28px 0 8px; }
a { color: #7d00b3; }
</style>
</head>
<body>
<header><div>Najm<h1>${title}</h1></div></header>
<main>${bodyHtml}</main>
</body>
</html>`;
}

/**
 * Builds the configured Express application (exported for unit/integration testing).
 */
export function createApp(options?: CreateAppOptions): Express {
  const app = express();
  app.set("trust proxy", true);

  // Twilio webhooks send application/x-www-form-urlencoded; Meta webhooks & checkout UI send JSON
  app.use(express.urlencoded({ extended: false }));
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );

  // Structured request & latency logging for Render monitoring (Day 7)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const startedAt = Date.now();
    res.on("finish", () => {
      const latencyMs = Date.now() - startedAt;
      if (req.path !== "/health") {
        console.info(
          `[HTTP] ${req.method} ${req.path} -> ${res.statusCode} (${latencyMs}ms)`
        );
      }
    });
    next();
  });

  // Static assets (public/checkout.html, public/simulator.html)
  app.use(express.static(PUBLIC_DIR));

  // Root & Render health/warm-up check
  app.get("/", (_req: Request, res: Response) => {
    res.status(200).json({
      service: "flight-concierge-agent",
      status: "ok",
      endpoints: {
        health: "GET /health",
        whatsappWebhook: "POST /webhook/whatsapp",
        webChat: "GET /chat",
        checkoutPage: "GET /checkout/:token",
        checkoutApi: "GET /api/checkout/:token",
        confirmBooking: "POST /api/confirm-booking",
        disruptionWebhook: "POST /webhook/disruption",
        disruptionSimulator: "GET /simulator.html",
      },
    });
  });

  app.get("/privacy", (_req: Request, res: Response) => {
    res
      .status(200)
      .type("text/html")
      .send(
        renderTextPage(
          "Privacy Policy",
          `<p>Najm is a flight assistant on WhatsApp and on our web chat page. This is a test version: it uses test flights, and no real card is charged.</p><h2>What we store</h2><ul><li>Your chat messages, and your WhatsApp number if you use WhatsApp</li><li>On the web chat page: a cookie that keeps your chat open for 7 days, and a scrambled form of your internet address for about a day, to stop misuse</li><li>Your traveler details: name, date of birth, email and, if the flight needs it, passport number, expiry date and nationality</li><li>Your searches, bookings and flight changes</li></ul><p>We never ask for or store card numbers.</p><h2>Who receives your data</h2><ul><li><strong>Google (Gemini API)</strong>: reads your messages, and any details you write in them, to understand and answer you. On Google's free plan, Google may use this content to improve its products and people may review it.</li><li><strong>Meta (WhatsApp)</strong>: delivers the messages, if you use WhatsApp.</li><li><strong>Duffel</strong>: receives your trip and traveler details to search and book flights with airlines.</li><li><strong>Supabase</strong>: stores our database.</li><li><strong>Vercel</strong>: runs our website and server.</li></ul><p>We do not sell your data or use it for ads.</p><h2>Delete your data</h2><p>See <a href="/data-deletion">how to delete your data</a>. During this test, please do not send information you would not want these services to process.</p>`
        )
      );
  });

  app.get("/data-deletion", (_req: Request, res: Response) => {
    res
      .status(200)
      .type("text/html")
      .send(
        renderTextPage(
          "Delete Your Data",
          `<p><strong>On the web chat page:</strong> choose <strong>Delete my data</strong>. This deletes your chat, your traveler details and your test bookings.</p><p><strong>On WhatsApp:</strong> to delete your chat history, send the word <strong>reset</strong> to Najm on WhatsApp. This does not delete your traveler details or bookings.</p><p>To delete those too, contact the project team from the same WhatsApp number. We delete them by hand.</p><p>This does not delete copies already received by WhatsApp, Google or Duffel. Their own privacy policies apply. See our <a href="/privacy">privacy policy</a>.</p>`
        )
      );
  });

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({
      status: "healthy",
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      configured: {
        gemini: Boolean(process.env.GEMINI_API_KEY?.trim()),
        duffel: Boolean(
          process.env.DUFFEL_ACCESS_TOKEN?.trim() &&
            process.env.DUFFEL_ACCESS_TOKEN.trim() !== "duffel_test_replace_me"
        ),
        supabase: Boolean(
          process.env.SUPABASE_URL?.trim() &&
            process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
        ),
        twilio: isTwilioConfigured(),
        metaWhatsapp: isMetaWhatsAppConfigured(),
        activeWhatsAppProvider: getActiveWhatsAppProvider(),
        disruptionAgent: Boolean(process.env.DISRUPTION_API_KEY?.trim()),
      },
    });
  });

  // [M2] Booking & Safety Gate — WhatsApp Webhook & Checkout routes
  app.use(
    options?.whatsappDeps
      ? createWhatsAppWebhookRouter(options.whatsappDeps)
      : whatsappWebhookRouter
  );
  app.use(
    options?.checkoutDeps
      ? createCheckoutRouter(options.checkoutDeps)
      : checkoutRouter
  );

  app.use(options?.chatDeps ? createChatRouter(options.chatDeps) : chatRouter);

  // [M3] Agent 3 — disruption recovery, protected by DISRUPTION_API_KEY
  app.use(disruptionRouter);

  // Global error handler (never leaks secrets or raw stack traces)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : "Internal server error";
    console.error(`[Server] Unhandled error: ${message}`);
    res.status(500).json({ error: "Internal server error." });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp();
  app.listen(port, () => {
    console.info(
      `[Server] Flight Concierge listening on port ${port} (BASE_URL=${process.env.BASE_URL || `http://localhost:${port}`})`
    );
  });
}
