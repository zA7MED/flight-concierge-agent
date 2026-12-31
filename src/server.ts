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
import { SUPPORT_EMAIL } from "./services/support.js";

const PUBLIC_DIR = path.resolve(__dirname, "../public");

export interface CreateAppOptions {
  whatsappDeps?: WhatsAppWebhookDeps;
  checkoutDeps?: CheckoutRouteDeps;
  chatDeps?: ChatRouteDeps;
}

const LOGO =
  '<svg class="logo" viewBox="0 0 510 358" fill="#fff" aria-hidden="true"><path d="M28.0851 0H141.847C158.319 0 177.28 11.8503 183.797 25.715L240.442 146.232C223.851 150.498 176.924 166.97 161.519 174.673L144.099 138.055L133.315 187.945C96.5795 206.55 51.43 238.783 24.293 271.015L73.2345 60.0808C82.1222 21.686 54.8666 9.00619 28.0851 0Z" /><path d="M324.341 0H415.944L387.74 121.821C356.1 124.665 324.578 128.575 293.294 133.789L324.341 0Z" /><path d="M376.957 158.201L344.724 297.086C339.154 321.497 342.472 343.539 387.74 357.048H272.2C255.965 357.048 238.546 343.776 232.265 330.266L193.396 247.552C214.253 228.591 238.309 213.304 263.787 199.795L272.911 220.77L280.021 191.855C309.647 176.806 344.131 165.074 376.957 158.201Z" /><path d="M0 357.048C70.3905 186.049 296.967 132.486 445.806 133.552C322.919 142.796 151.209 205.246 92.0764 357.048H61.9768C98.9496 260.943 173.369 213.068 231.317 181.901C165.785 202.876 70.6275 257.269 31.4032 357.048H0Z" /><path d="M434.549 110.207L509.205 127.153L437.393 155.831L453.035 132.249L434.549 110.207Z" /></svg>';

/** A simple text page in the same style as the chat and payment pages. */
const SUPPORT_LINK = `<a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>`;

function renderTextPage(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#A900C7">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<title>${title} | Najm</title>
<style>
body { margin: 0; background: #f8f4fb; color: #1f0a33; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
header { background: linear-gradient(180deg, #a900c7 0%, #52009e 100%); color: #fff; padding: 12px 12px 64px; }
header a { display: inline-flex; align-items: center; gap: 12px; min-height: 44px; color: #fff; font-weight: 600; text-decoration: none; }
header > div, main { max-width: 720px; margin: 0 auto; }
.logo { width: 44px; height: auto; }
main { box-sizing: border-box; width: calc(100% - 24px); margin: -44px auto 32px; background: #fff; border-radius: 28px; padding: 24px 24px 28px; }
h1 { font-size: 26px; line-height: 1.25; margin: 0 0 12px; }
h2 { font-size: 18px; margin: 28px 0 8px; }
ul { padding-inline-start: 20px; }
main a { color: #7d00b3; }
:focus-visible { outline: 3px solid #7d00b3; outline-offset: 2px; }
header :focus-visible { outline-color: #fff; }
</style>
</head>
<body>
<header><div><a href="/chat">${LOGO}Najm</a></div></header>
<main><h1>${title}</h1>${bodyHtml}</main>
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

  // Static assets (public/icon.svg, public/checkout.html, public/simulator.html)
  app.use(express.static(PUBLIC_DIR));

  app.get("/privacy", (_req: Request, res: Response) => {
    res
      .status(200)
      .type("text/html")
      .send(
        renderTextPage(
          "Privacy policy",
          `<p>Najm is a flight assistant on WhatsApp and on our web chat page. This is a test version: it uses test flights, and no real card is charged.</p><h2>What we store</h2><ul><li>Your chat messages, and your WhatsApp number if you use WhatsApp</li><li>On the web chat page: a cookie that keeps your chat open for 7 days, and a scrambled form of your internet address for about a day, to stop misuse</li><li>Your traveler details: name, date of birth, email and, if the flight needs it, passport number, expiry date and nationality</li><li>Your searches, bookings and flight changes</li></ul><p>We never ask for or store card numbers.</p><h2>Who receives your data</h2><ul><li><strong>Google (Gemini API)</strong>: reads your messages, and any details you write in them, to understand and answer you. On Google's free plan, Google may use this content to improve its products and people may review it.</li><li><strong>Meta (WhatsApp)</strong>: delivers the messages, if you use WhatsApp.</li><li><strong>Duffel</strong>: receives your trip and traveler details to search and book flights with airlines.</li><li><strong>Supabase</strong>: stores our database.</li><li><strong>Vercel</strong>: runs our website and server.</li></ul><p>We do not sell your data or use it for ads.</p><h2>Delete your data</h2><p>See <a href="/data-deletion">how to delete your data</a>. During this test, please do not send information you would not want these services to process.</p><h2>Contact us</h2><p>For questions or help with a booking, email ${SUPPORT_LINK}.</p>`
        )
      );
  });

  app.get("/data-deletion", (_req: Request, res: Response) => {
    res
      .status(200)
      .type("text/html")
      .send(
        renderTextPage(
          "Delete your data",
          `<p><strong>On the web chat page:</strong> choose <strong>Delete my data</strong>. This deletes your chat, your traveler details and your test bookings.</p><p><strong>On WhatsApp:</strong> to delete your chat history, send the word <strong>reset</strong> to Najm on WhatsApp. This does not delete your traveler details or bookings.</p><p>To delete those too, email ${SUPPORT_LINK} and include your WhatsApp number. We delete them by hand.</p><p>This does not delete copies already received by WhatsApp, Google or Duffel. Their own privacy policies apply. See our <a href="/privacy">privacy policy</a>.</p>`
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
