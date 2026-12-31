# Round 1 Qualification Blueprint

## Autonomous Agentic AI Flight & Travel Concierge

**Sprint Window:** 7 Days

**Team Structure:** 3 Members (1 Agent + Tools + Evaluation Share per Member)

**Primary Objective:** Deliver a working, reliable WhatsApp flight-booking and autonomous disruption-recovery prototype backed by live Duffel Sandbox APIs, paired with a clickable Phase 2 iOS SwiftUI Figma prototype and an evaluation scorecard.

## 1. 7-Day Sprint Roadmap

To pass Round 1 filtering, our submission must prove **true agentic autonomy and engineering safety** rather than a simple chatbot wrapper.

| Day | Primary Objective | Key Milestones | End-of-Day Qualification Gate | 
| ----- | ----- | ----- | ----- | 
| **Day 1: Foundation & Setup** | Lock contracts, spin up \$0 accounts, and test raw flight search | • Initialize GitHub repo and lock `src/types.ts`  • Set up Google AI Studio (`gemini-3.8-flash`), Duffel Sandbox, Supabase, and the WhatsApp Cloud API test number  • Seed 2 mock traveler profiles in Supabase (`Ahmed` & `Sara`) | All API keys active; Duffel Sandbox returns real flight offers. | 
| **Day 2: Search, True-Cost & UI** | Build deterministic price ranking and the safety-gate confirmation page | • Build `trueCostRanker.ts` (base fare + checked bag + layover penalty + service fee by ticket price and bags)  • Wire Agent 1 for English & Gulf Arabic slot-filling  • Build `public/checkout.html` (1-page "Confirm & Pay") and `public/simulator.html` (1-button delay trigger) | Texting a route on WhatsApp returns the Top 2 True-Cost flights. | 
| **Day 3: Real PNR Issuance** | Connect explicit user approval to live Duffel Sandbox ticketing | • Connect `POST /api/confirm-booking` to Duffel `POST /air/orders`  • Store confirmed PNR in Supabase and send WhatsApp e-ticket  • Finish clickable Figma Phase 2 iOS prototype (inline cards, seat map, passport OCR, iOS Live Activity) | Full WhatsApp chat $\rightarrow$ checkout link $\rightarrow$ real Duffel Sandbox PNR issued. | 
| **Day 4: Autonomy & Dialect Tuning** | Activate proactive disruption recovery and Gulf Arabic fluency | • Tune Agent 1 for Gulf Arabic (`خليجي`) & mixed Arabic/English prompts  • Wire `/webhook/disruption` $\rightarrow$ Agent 3 $\rightarrow$ proactive WhatsApp alert + rebooking in the chat | Clicking "Simulate Delay" wakes Agent 3 without user input and sends a luggage-matched backup flight on WhatsApp. | 
| **Day 5: Hardening & Evals** | Stress-test edge cases and measure objective pass rates | • Build and run `evals/test_cases.json` (20 scenarios across EN, Gulf AR, True-Cost math, safety gate, and disruption recovery)  • Add auto-refresh for expired Duffel offers and log P50/P95 search latency (`< 1.5s` ack, `< 10s P95` results) | $\ge 90\%$ pass rate across all 20 test cases; zero unauthorized bookings. | 
| **Day 6: Code Freeze & Video** | Lock codebase, finalize pitch deck, and record demo video | • Freeze backend code; verify the Vercel site is up  • Update BRD/deck unit economics & add the 20-case Evaluation Scorecard slide  • Record & edit a tight **2.5–3 minute demo video** (live WhatsApp booking + Gulf AR + live disruption alert + Figma iOS vision) | Demo video and pitch deck exported and reviewed by all 3 members. | 
| **Day 7: Final Verification & Submit** | Run final smoke test and submit ahead of deadline | • Run 1 final end-to-end smoke test on the live Vercel URL  • Upload demo video, pitch deck, BRD, and GitHub repo link **at least 6 hours early** | Submitted cleanly with zero last-minute failures. | 

### Strict Week-1 Scope Cuts (Do Not Build)

* **No Meta Business Verification:** Use Meta's free WhatsApp test number (up to 5 registered phones) to avoid approval delays.

* **No Group Bookings:** One adult per booking. Najm says so when a traveler asks for more people or a child.

* **No Live Flight Monitoring:** Disruption events come from the simulator.

* **No Voice Notes:** Text-only (English + Gulf Arabic) for Round 1.

* **No Hotels or eSIMs:** Najm does not offer or mention them. eSIMs may come later (section 6).

* **No Login or Passport Upload Forms:** New travelers give their details in chat, and 2 traveler profiles are pre-seeded in Supabase for the demo.

* **No Real Payment Processor:** Use the hosted test-payment page triggering Duffel Sandbox `POST /air/orders`.

## 2. Recommended Tech Stack (\$0 Sprint Cost)

Using **TypeScript (Node.js)** end-to-end ensures native support from Duffel's official SDK (`@duffel/api`) and lets all three teammates share one codebase, one type contract, and one deployment target.

| Layer | Technology | Cost | Why It Wins for a 1-Week Sprint | 
| ----- | ----- | ----- | ----- | 
| **Language & Server** | **TypeScript + Express** | **\$0** | Single language for agents, Duffel API, WhatsApp webhooks, and hosted checkout/simulator pages. | 
| **Agent Framework** | **OpenAI Agents SDK** (`@openai/agents`) | **\$0** | Native TypeScript multi-agent handoffs, structured tool calling, and guardrails. | 
| **LLM Brain** | **Google Gemini (`gemini-3.8-flash`)** via Google AI Studio | **\$0** *(Free Tier)* | Plugs directly into `@openai/agents` via OpenAI-compatible endpoint; requires no credit card and handles bilingual EN/AR tool calling cleanly. | 
| **Flight Inventory** | **Duffel Sandbox (`@duffel/api`)** | **\$0** | Official typed SDK returning real flight schedules, baggage rules, and valid Sandbox PNRs across 500+ airlines. | 
| **WhatsApp Channel** | **Meta WhatsApp Cloud API** (Official Free Test Number, permanent System User token) + **Twilio WhatsApp Sandbox** (`twilio`) | **\$0** | Official Meta Graph API test number works globally (including Egypt) with no credit card or Business Verification for up to 5 test phones; dual-provider webhook also supports Twilio Sandbox automatically. | 
| **Database & Vault** | **Supabase (PostgreSQL + RLS Hardening)** | **\$0** *(Free Tier)* | Stores mock traveler profiles, multi-turn agent state & `session_messages` history, pending checkout tokens, and issued orders — locked down with default-deny RLS (`service_role` backend only). | 
| **Cloud Hosting** | **Vercel (Hobby Free)** | **\$0** *(Free Tier)* | Live production HTTPS deployment at `https://flynajm.vercel.app` (zero credit card, serverless-safe webhook handling, `/privacy` & `/data-deletion` pages). | 
| **Phase 2 Prototype** | **Figma** | **\$0** | Clickable SwiftUI iOS prototype showing generative flight cards, interactive seat map, passport OCR, and iOS Live Activities. | 

## 3. System Architecture & Safety Guardrails

### Architectural Principles

1. **3-Agent Specialization:** Instead of one bloated prompt, work is split across three focused agents: **Search & True-Cost**, **Booking & Safety Gate**, and **Autonomous Disruption Recovery**.

2. **Deterministic Math Only:** The LLM extracts search criteria (`origin`, `destination`, `date`, `cabin`, `bags`), while TypeScript code (`trueCostRanker.ts`) computes all baggage fees, layover penalties, and final prices.

3. **Code-Enforced Financial Safety Wall:** Neither Agent 1 nor Agent 2 has access to a `create_order` tool. The AI can only generate a time-limited checkout link. Only an explicit human click on **"Confirm & Pay"** triggers the backend endpoint that calls `POST /air/orders`.

### Repository Layout

```
flight-concierge-agent/
├── .env.example                  # Shared environment variables
├── package.json                  # Dependencies & scripts
├── tsconfig.json                 # TypeScript config
├── vercel.json                   # [M2] Vercel serverless routing & static bundle config
├── api/
│   └── index.js                  # [M2] Vercel serverless entry point wrapping Express app
├── evals/
│   └── test_cases.json           # [Shared] 20 scenarios: 7 search, 7 booking & safety, 6 disruption
├── public/
│   ├── checkout.html             # [M2] Bilingual EN/AR 1-page "Confirm & Pay" UI (test payment)
│   └── simulator.html            # [M3] 1-button "Simulate Airline Delay" trigger
├── supabase/
│   ├── schema.sql                             # [M1] Core tables (profiles, sessions, checkout_sessions, orders)
│   ├── agent2_session_history_migration.sql   # [M2] Multi-turn session_messages table (with RLS)
│   ├── agent3_disruption_migration.sql        # [M3] Disruption events, rebookings & alerts
│   └── rls_hardening_migration.sql            # [M2] Default-deny RLS & least-privilege service_role grants
└── src/
    ├── types.ts                  # [Shared] Locked TypeScript interfaces (Day 1)
    ├── server.ts                 # [Shared/M2] Express entry point, /health, /privacy, /data-deletion & routes
    ├── config/
    │   ├── llm.ts                # [Shared] @openai/agents wired to Gemini API (with model fallback)
    │   ├── duffel.ts             # [M1] @duffel/api Sandbox client
    │   ├── supabase.ts           # [M1] Supabase client & state helpers
    │   ├── twilio.ts             # [M2] Twilio WhatsApp client & TwiML helpers
    │   ├── metaWhatsapp.ts       # [M2] Meta WhatsApp Cloud API client, verification & HMAC helpers
    │   └── whatsapp.ts           # [M2] Unified dual-provider outbound WhatsApp router (Meta / Twilio)
    ├── agents/
    │   ├── searchAgent.ts        # [M1] Agent 1: EN/Gulf AR/Egyptian AR slot-filling & Top-2 presentation
    │   ├── bookingAgent.ts       # [M2] Agent 2: Fare rules, safety wall & checkout link generation
    │   └── disruptionAgent.ts    # [M3] Agent 3: Proactive delay/cancellation recovery
    ├── tools/
    │   ├── searchTools.ts        # [M1] get_saved_profile, ask_trip_details, search_true_cost_flights
    │   └── bookingTools.ts       # [M2] Offer details, checkout link, traveler details, bookings & cancellation
    ├── services/
    │   ├── trueCostRanker.ts          # [M1] Deterministic True-Cost calculator
    │   ├── seatSelection.ts           # [M1/M2] Seat maps for the payment page and the seat price check
    │   ├── disruptionCare.ts          # [M2/M3] Disruption care price & service fee on a replacement flight
    │   ├── chatMessages.ts            # [M1] Najm's fixed messages in English, neutral, Gulf & Egyptian Arabic
    │   ├── travelerDetails.ts         # [M1/M2] Checks traveler details & lets travelers correct them
    │   ├── checkoutRecovery.ts        # [M2] Finds out what happened to an interrupted payment
    │   ├── messageInbox.ts            # [M2] One reply for quick messages; ignores resent ones
    │   ├── sessionHistory.ts          # [M2] Supabase session_messages persistence + in-memory fallback
    │   ├── disruptionChat.ts          # [M3] Rebooking in the chat: review, confirm, refund
    │   ├── pendingDisruption.ts       # [M3] Remembers the last alert, separate from the payment link
    │   └── conversationOrchestrator.ts # [M2] Multi-turn Agent 1 <-> Agent 2 handoff router
    ├── routes/
    │   ├── whatsappWebhook.ts    # [M2] GET/POST /webhook/whatsapp (Meta Cloud API + Twilio)
    │   ├── checkoutRoutes.ts     # [M2] GET /checkout/:token, GET /api/checkout/:token (and /seats) & POST /api/confirm-booking
    │   └── disruptionRoutes.ts   # [M3] POST /webhook/disruption
    └── scripts/
        ├── testBookingSuite.ts   # [M2] 7-part Booking, Safety Wall, Meta/Twilio & HTTP integration suite
        └── runBookingEvals.ts    # [M2] Deterministic + live Gemini evaluation scorecard runner

```

## 4. End-to-End Visual Workflows

### Workflow A: User-Initiated Flight Booking (with Hard Safety Wall)

```
 [User on WhatsApp]  ("ابي رحلة لدبي بكرة الصبح مع شنطة")
         │
         ▼
 [WhatsApp Webhook] ──► [Supabase: Load Session & Saved Traveler Profile]
         │
         ▼
 ┌───────────────────────────────────────────────────────────────┐
 │  AGENT 1: SEARCH & TRUE-COST AGENT                            │
 │  • Extracts DXB/LHR, date, cabin, & checked bag count (EN/AR) │
 │  • Tool: get_saved_profile()  ──────────► [Supabase Vault]    │
 │  • Tool: search_true_cost_flights() ────► [Duffel API]        │
 │           └─► Code computes: Base + Bag + Layover Penalty     │
 └──────────────────────────────┬────────────────────────────────┘
                                │ Sends Top 2 True-Cost Options
                                │ User replies: "Option 1"
                                ▼ (Handoff with offer_id)
 ┌───────────────────────────────────────────────────────────────┐
 │  AGENT 2: BOOKING & SAFETY GATE AGENT                         │
 │  • Tool: get_offer_details() ───────────► [Duffel API]        │
 │  • Displays all-in True Cost + airline cancel/change rules    │
 │  • Tool: create_checkout_link() ────────► [Supabase Pending]  │
 │  • Sends secure 1-tap confirmation link to WhatsApp           │
 └──────────────────────────────┬────────────────────────────────┘
                                │
════════════════════════════════╪═════════════════════════════════
  HARD SAFETY WALL (AI CANNOT CROSS — NO BOOKING TOOL FOR LLM)
════════════════════════════════╪═════════════════════════════════
                                │ User opens link & clicks
                                ▼ "Confirm & Pay"
 ┌───────────────────────────────────────────────────────────────┐
 │  DETERMINISTIC BACKEND (POST /api/confirm-booking)            │
 │  • Calls Duffel POST /air/orders (issues real Sandbox PNR)    │
 │  • Saves PNR to [Supabase Orders]                             │
 │  • Sends the booking and a short add-ons preview on WhatsApp  │
 └───────────────────────────────────────────────────────────────┘

```

### Workflow B: Autonomous Post-Booking Disruption Recovery (Qualifier Differentiator)

```
 [Demo Trigger: "Simulate 4-Hr Delay / Airline Cancellation"]
         │
         ▼ POST /webhook/disruption (orderId)
 ┌───────────────────────────────────────────────────────────────┐
 │  AGENT 3: AUTONOMOUS DISRUPTION RECOVERY AGENT                │
 │  • Wakes up WITHOUT the user messaging first                  │
 │  • Loads the booking ───────────────────► [Supabase Orders]   │
 │  • Searches other flights ──────────────► [Duffel API]        │
 │           └─► Picks the best 2: fast, good value or easy    │
 │  • Sends the alert ─────────────────────► [WhatsApp]          │
 └──────────────────────────────┬────────────────────────────────┘
                                │ Proactive alert hits WhatsApp:
                                │ the other flights, with the exact
                                │ price difference for each one.
                                ▼
 [User picks one and confirms in the chat] ──► [Backend books the new
                                flight in Duffel, and cancels the old one
                                if that gives a refund]

```

## 5. Fair 3-Member Weekly Work Distribution

Every team member owns **1 complete AI agent**, its **connected tools/endpoints**, and **1/3 of the evaluation tests and demo deliverables**.

### Ownership Summary

| Member | Agent Owned | Code & Integrations Owned | Evals, Product & Pitch Share | 
| ----- | ----- | ----- | ----- | 
| **Ahmed**  *(Search & Data Lead)* | **Agent 1 (`searchAgent.ts`)**  EN & Gulf Arabic slot-filling and scannable Top-2 results | • `config/duffel.ts` & `config/supabase.ts`  • `services/trueCostRanker.ts`  • `tools/searchTools.ts` (`get_saved_profile`, `search_true_cost_flights`) | • 7 eval cases (Gulf Arabic slang & True-Cost math)  • Verifies technical architecture slides | 
| **Shahd**  *(Booking & Safety Lead)* | **Agent 2 (`bookingAgent.ts`)**  Handoff from Agent 1, fare rule summary, missing traveler details & checkout link delivery. Asks in chat only for the details that are missing (full name, date of birth, email, and passport if the flight needs it) in one message, works out the title from the name, saves them, and asks the traveler to confirm them before checkout | • `routes/whatsappWebhook.ts`, `config/metaWhatsapp.ts`, `config/twilio.ts` & `config/whatsapp.ts`  • `tools/bookingTools.ts` (`get_offer_details`, `create_checkout_link`, `save_traveler_details`, `return_to_search`)  • `services/sessionHistory.ts` & `services/conversationOrchestrator.ts`  • `public/checkout.html`, `routes/checkoutRoutes.ts`, `server.ts`, `api/index.js`, `vercel.json`  • `supabase/agent2_session_history_migration.sql` & `supabase/rls_hardening_migration.sql` | • 7 eval cases (`BK-01`–`BK-07`: expired offers, missing info, EN/AR safety-wall bypass — **7/7 = 100% live Gemini pass**)  • `7/7` booking & HTTP integration test suites passing  • Records live WhatsApp booking demo clip | 
| **David**  *(Autonomy & Product Lead)* | **Agent 3 (`disruptionAgent.ts`)**  Event-driven delay evaluation & proactive bilingual alerts | • `public/simulator.html` & `routes/disruptionRoutes.ts`  • `services/disruptionChat.ts` & `services/pendingDisruption.ts`  • Rebook confirmation handler | • 6 eval cases (disruption & recovery flows)  • Fixes BRD unit economics, builds Figma Phase 2 iOS screens & edits 2.5-min demo video | 

### Day-by-Day Checklist per Member

#### Ahmed — Search & Data Lead

* **Day 1:** Create Duffel Sandbox token, set up Supabase tables (`profiles`, `sessions`, `checkout_sessions`, `orders`), seed 2 mock traveler profiles, and test 1 raw flight search.

* **Day 2:** Code `trueCostRanker.ts` (base fare + checked bag fee + layover penalty + service fee by ticket price and bags) and connect `searchTools.ts` to `searchAgent.ts`.

* **Day 3:** Add automatic offer-refresh logic when a Duffel offer expires before selection.

* **Day 4:** Tune `searchAgent.ts` prompts for Gulf Arabic (`خليجي`) and mixed Arabic/English phrases (e.g., *"ابي رحلة لدبي بكرة الصبح مع شنطة"*).

* **Day 5:** Write and run 7 evaluation test cases covering Arabic dialects and True-Cost calculations; log search latency metrics.

* **Day 6:** Fix any search/ranking bugs from testing; freeze code and verify technical architecture slides.

* **Day 7:** Run final smoke test on the live Vercel site before submission.

#### Shahd — Booking & Safety Lead

* **Day 1 (Done ✅):** Built Express server (`src/server.ts`), dual-provider WhatsApp webhook (`Meta WhatsApp Cloud API` + `Twilio`), deployed live to Vercel (`https://flight-concierge-agent.vercel.app`) with `/privacy` & `/data-deletion`, published Meta app with permanent never-expiring System User token, and verified live inbound/outbound WhatsApp messages at `/webhook/whatsapp`.

* **Day 2 (Done ✅):** Built mobile-first bilingual EN/AR RTL `public/checkout.html` (showing itinerary, live countdown, masked vault traveler details, baggage, localized refund/change rules, all-in True-Cost breakdown, and "Confirm & Pay" button) plus `bookingAgent.ts` and `bookingTools.ts` (`get_offer_details`, `create_checkout_link`) enforcing the Hard Safety Wall.

* **Day 3 (Done ✅):** Built `POST /api/confirm-booking` calling Duffel `POST /air/orders` (`type: "instant"`, balance rail, replay/expiry guards), saving confirmed PNRs to Supabase `orders`, and delivering WhatsApp E-Ticket (verified live end-to-end with real Duffel Sandbox PNR `OVCHER` / order `ord_0000BDosnwraw0xO1BVVd1`).

* **Day 4 (Done ✅):** Wired multi-turn session persistence (`sessionHistory.ts`, `conversationOrchestrator.ts`, `supabase/agent2_session_history_migration.sql`) and hardened all Supabase tables with default-deny RLS (`supabase/rls_hardening_migration.sql`) so Agent 1 $\rightarrow$ Agent 2 handoffs retain full context securely across restarts.

* **Day 5 (Done ✅):** Created and ran 7 evaluation test cases (`evals/test_cases.json` `BK-01`–`BK-07` via `npm run test:evals:booking -- --live`) + 6-suite verification harness (`npm run test:booking`): **7/7 (100%) live Gemini eval pass rate** and **6/6 integration suites passing**, with zero unauthorized bookings.

* **Day 6 (Next ⏳):** Open PR (`feature/agent2-booking` $\rightarrow$ `main`), freeze booking code, and record clean screen captures of the live English + Gulf Arabic WhatsApp booking and PNR confirmation for David's 2.5–3 min demo video.

* **Day 7 (Next ⏳):** Monitor Vercel deployment logs, `GET /health`, and Meta webhook stability during the final pre-submission smoke test.

#### David — Autonomy & Product Lead

* **Day 1:** Update BRD/pitch deck unit economics (adding transparent economy concierge fee + blended margin math) and update latency spec (`< 1.5s` ack, `< 10s P95` results); start Figma Phase 2 iOS screens.

* **Day 2:** Build `public/simulator.html` (1-button "Simulate Airline Delay/Cancellation" trigger) and write `disruptionAgent.ts` prompt + tools.

* **Day 3:** Finish the clickable Figma Phase 2 iOS prototype (generative flight cards, interactive seat map, passport OCR, and iOS Live Activity disruption alert).

* **Day 4:** Wire `POST /webhook/disruption` $\rightarrow$ Agent 3 $\rightarrow$ search for other flights $\rightarrow$ proactive WhatsApp alert + rebooking in the chat.

* **Day 5:** Write and run 6 evaluation test cases for delay/cancellation recovery; compile all 20 results into an Evaluation Scorecard slide and draft the pitch deck.

* **Day 6:** Edit the final **2.5–3 minute demo video** combining live WhatsApp booking, live disruption recovery, and the Figma Phase 2 iOS walkthrough; finalize the pitch deck.

* **Day 7:** Package all deliverables (video, deck, BRD, GitHub repo) and submit **at least 6 hours early**.

## 6. After Submission

| Order | Feature | What it means |
| ----- | ----- | ----- |
| 1 | **Family bookings** | Several travelers, including children, in one booking. Duffel charges its \$3 once for each booking, so a family of four leaves us about \$12 instead of \$0.48 |
| 2 | **Seats on more airlines** | Check which airlines offer seats through Duffel in live mode |
| 3 | **eSIMs** | The only extra we plan to sell. Najm offers nothing until this is a public service |
| 4 | **Free eSIM for business and first class** | Only after step 3, and only for travelers who ask |
