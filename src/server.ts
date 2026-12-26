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
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Privacy Policy — Flight Concierge Agent</title></head><body style="font-family:sans-serif;max-width:680px;margin:40px auto;padding:0 16px;line-height:1.6"><h1>Privacy Policy — Flight Concierge Agent</h1><p>Flight Concierge Agent is a Round 1 sandbox prototype operating with Duffel Sandbox test inventory. Traveler data is stored in an access-controlled Supabase database and never shared with third parties outside sandbox flight search and booking APIs. No real credit card numbers are collected or stored.</p></body></html>`
      );
  });

  app.get("/data-deletion", (_req: Request, res: Response) => {
    res
      .status(200)
      .type("text/html")
      .send(
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Data Deletion Instructions — Flight Concierge Agent</title></head><body style="font-family:sans-serif;max-width:680px;margin:40px auto;padding:0 16px;line-height:1.6"><h1>User Data Deletion Instructions</h1><p>To delete your chat session history immediately, send the word <strong>reset</strong> to our WhatsApp concierge. To delete your saved traveler profile and order records, contact the project team and your Supabase records will be permanently removed.</p></body></html>`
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
