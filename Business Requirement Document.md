# Business Requirements Document (BRD)
## Autonomous Agentic AI Flight & Travel Concierge

---

### 1. Executive Summary

#### 1.1 Project Overview
This project delivers an AI-native, agentic travel concierge that enables users to search, filter, and autonomously book flights, baggage, seats, hotels, and roaming eSIMs via natural language—without relying on traditional metasearch redirect links. To balance rapid validation with a rich visual booking experience, the product follows a deliberate two-stage interface rollout: launching as a **WhatsApp MVP** for Round 1 to validate the core agentic engine quickly, then graduating to a dedicated **native iOS application (SwiftUI via TestFlight)** during the accelerator to unlock generative UI cards, interactive seat maps, passport OCR, and Apple Pay.

#### 1.2 Vision & Value Proposition ("Global Engine, MENA Launchpad")
Unlike legacy aggregators (Wego, Skyscanner), form-heavy OTAs (Booking.com, Expedia), or first-generation AI travel chatbots that stop at link redirects, our agent executes **end-to-end direct bookings** across 500+ global airlines using modern API infrastructure (**Duffel NDC/GDS**). While our engine supports any airline, country, and language worldwide (starting with English and Arabic), our initial go-to-market targets high-spending GCC and MENA travelers—combining True-Cost upfront transparency, regional dialect support, and autonomous post-booking disruption recovery.

#### 1.3 Target Audience
* **Frequent Travelers & Mobile-First Flyers (Primary — GCC & MENA):** Value speed, native Apple Pay convenience, bilingual English/Arabic support, and transparent all-in pricing over multi-tab comparison.
* **Global & Diaspora Travelers:** Require seamless international multi-airline connectivity, visa hints, and automated disruption protection.
* **Future Expansion — SMB & Business Class Flyers:** Require reliable global inventory, fast rebooking during schedule changes, and zero-friction payment handling.

---

### 2. Business Objectives & Success Metrics

#### 2.1 Core Objectives
* **True Agentic Execution:** Take users from a natural language prompt (*"Book me a direct morning flight from Dubai to London tomorrow with a checked bag"*) to a confirmed airline PNR/e-ticket in under 30 seconds.
* **Proactive Post-Booking Autonomy:** Move beyond linear chatbot slot-filling by using event-driven webhooks to detect flight delays/cancellations and proactively hold or rebook backup seats.
* **Cost Competitiveness & Sustainable Unit Economics:** Keep base economy fares equal to direct airline pricing via Direct Card Pass-Through, generating sustainable margins through bundled ancillary services, dynamic premium-cabin markups, hotel/eSIM cross-sells, and a VIP membership.

#### 2.2 Target Beta Assumptions (KPIs)
*Note: Because traditional OTA web conversion sits in the low single digits due to form fatigue, the following metrics serve as **target beta assumptions** to be measured and validated during our closed beta:*
* **Chat-to-Booking Conversion Rate:** Target $\ge 8\%$ of completed searches resulting in issued tickets (driven by zero form-filling and saved passport profiles).
* **Ancillary & Cross-Sell Attachment Rate:** Target $\ge 35\%$ of bookings including checked bags, preferred seat selection, hotel stays, or roaming eSIMs.
* **Disruption Recovery Speed:** Target $< 2$ minutes from airline schedule-change webhook receipt to presenting a ready-to-confirm backup itinerary.

---

### 3. System Architecture & Technical Scope

#### 3.1 Core Tech Stack
* **Client Interfaces (Phased Rollout):**
  * **Phase 1 — WhatsApp MVP (Round 1 Validation):** Text-driven conversational interface used to rapidly validate end-to-end LLM tool-calling, True-Cost ranking, and live Sandbox PNR issuance without frontend overhead.
  * **Phase 2 — Flagship Native iOS App (SwiftUI / TestFlight):** Replaces WhatsApp as the primary booking interface once qualified for the accelerator. Delivers a generative UI chat stream rendering inline True-Cost flight cards, interactive seat maps, on-device camera OCR for passport scanning, Apple Pay / 3DS checkout, and **iOS Live Activities** for real-time disruption alerts. *(WhatsApp may optionally be retained only as a lightweight alert bridge that deep-links directly into the iOS app.)*
* **AI & Conversational Orchestration:** LLM with structured tool-calling (OpenAI Agents SDK / LangGraph) handling bilingual (English/Arabic, including Gulf dialects) slot-filling, regional preference filtering, and autonomous tool execution.
* **Flight Inventory & Ticketing Engine:** **Duffel API** (Sandbox Mode for championship/accelerator; Live Mode post-incorporation) connecting to 500+ global airlines via NDC and GDS rails.
* **User Identity & Vault:** Encrypted Supabase/PostgreSQL database storing passenger profiles (passport number, expiry, DOB, frequent flyer numbers) with data deletion on request.
* **Payment & Settlement Layer:** **Duffel Direct Card Pass-Through** (`type: "card"` with 3D Secure sessions) so airlines absorb core card acquiring fees, paired with Stripe for VIP subscription billing. *(Phase 2. Round 1 uses Duffel's test balance, so no card is charged.)*

#### 3.2 What Works in Round 1

| Works today | Comes later |
| --- | --- |
| Chat in English, Gulf, Egyptian and neutral Arabic | Voice messages, more languages |
| Search with full prices (bags and service fee included), one-way or round trip | Seats, prayer-friendly layovers, visa hints |
| Booking for one adult per chat | Children and group bookings |
| Payment page with a test payment and a real Duffel Sandbox booking number | Real card payments |
| Showing, changing and cancelling a booking in the chat | |
| Finding and booking another flight after a delay or cancellation, started by the simulator | Live monitoring of airline changes |
| | Hotels, eSIMs, VIP membership and the iOS app |

#### 3.3 System Architecture Pipeline
1. **Stage 1 (Intent & Vault):** User sends a bilingual text prompt (voice in Phase 2) $\rightarrow$ LLM extracts IATA codes, dates, and preferences, auto-filling saved traveler data from the encrypted vault (or scanning a passport via iOS OCR in Phase 2).
2. **Stage 2 (Search & True-Cost Ranking):** Agent calls Duffel `POST /air/offer_requests` $\rightarrow$ Custom TypeScript ranking engine filters expired fares, bakes checked bag fees and layover penalties into the True Cost, and presents the top 2 matches (structured messages in Phase 1; inline SwiftUI cards in Phase 2). Regional filters (e.g., prayer-friendly layovers, visa hints) come in Phase 2.
3. **Stage 3 (Explicit Confirmation & 3DS Gate):** Agent displays the all-in price and airline cancellation/change rules $\rightarrow$ User explicitly confirms via secure 3DS payment link (Phase 1) or biometric Apple Pay modal (Phase 2). No payment executes without explicit approval.
4. **Stage 4 (Order & Ticketing):** Agent calls Duffel `POST /air/orders` $\rightarrow$ Official airline PNR and e-ticket are generated instantly.
5. **Stage 5 (Autonomous Disruption Recovery & Cross-Sell):** A disruption event for an issued order (sent by our simulator in Round 1; by live Duffel webhooks from Phase 2) triggers an alert (WhatsApp in Phase 1; iOS Live Activity in Phase 2) with a pre-staged backup flight via Duffel's order change/cancellation endpoints. Post-booking, the agent previews hotel (Duffel Stays / LiteAPI) and roaming eSIM (Airalo) add-ons, which can be bought from Phase 2.

---

### 4. Functional Requirements

#### 4.1 Conversational Slot-Filling & Regional Intelligence
* **FR-1.1:** The agent must gather mandatory parameters (Origin IATA, Destination IATA, Departure Date, Cabin Class, Baggage Preference, and Passenger Details) before triggering booking endpoints.
* **FR-1.2:** The agent must support bilingual English and Arabic interactions (including Gulf dialects and mixed Arabic/English) with architecture ready to scale to additional languages.
* **FR-1.3:** The agent must support returning users by auto-filling encrypted passport data upon confirmation, and new iOS users (Phase 2) via on-device passport camera OCR.

#### 4.2 True-Cost Flight Ranking
* **FR-2.1:** The agent must calculate upfront door-to-door pricing by incorporating mandatory checked baggage fees and taxes into the initial comparison, eliminating checkout price jumps.
* **FR-2.2:** The agent must penalize excessive layovers and support optional regional preferences (e.g., prayer-friendly transit windows, GCC visa requirement hints).

#### 4.3 Direct Booking, Changes & Cross-Sells
* **FR-3.1:** The system must issue live PNRs directly within WhatsApp (Phase 1) and the native iOS app (Phase 2) using Duffel's order creation endpoint.
* **FR-3.2:** The system must support self-service cancellations and itinerary changes using Duffel's order cancellation and change endpoints, surfacing airline fare rules before purchase.
* **FR-3.3:** The system must bundle standard retail ancillary margins on bags/seats and dynamic percentage markups on premium cabins transparently into the upfront quoted price.
#### 4.4 Proactive Disruption Recovery (Agent 3)
* **FR-4.1 (Disruption Monitoring & Thresholds):** The agent must react to every disruption event it receives for an active booking. In Round 1 these events come from the simulator; live airline monitoring starts in Phase 2. Minor delays (**< 120 minutes**) trigger silent monitoring and Supabase status logging only (no Duffel search calls or passenger alerts). Major disruptions (**≥ 120 minutes delay**, **cancellation**, or **missed connection**) immediately trigger the automated recovery pipeline.
* **FR-4.2 (True-Cost Recovery Scoring & Top-2 Ranking):** Replacement options fetched from Duffel must be scored using a passenger-impact True-Cost model before Gemini AI generates personalized reasoning and alerts:
  $$\text{True-Cost} = \Delta \text{Fare} + (\text{Arrival Delay Hours} \times \$50) + (\text{Extra Stops} \times \$75) + \text{Cabin Downgrade Penalty} + (\text{Missing Checked Bags} \times \$35 \text{ per traveler})$$
  The agent must present the top 2 alternatives, each labeled **Fastest Arrival**, **Best Value (Lowest True-Cost)** or **Most Convenient** (direct / matching airline & cabin).
* **FR-4.3 (1-Tap Rebooking & Group Integrity):** Upon explicit passenger confirmation, the agent must execute rebooking via Duffel, issue a new PNR, log the full audit trail in Supabase, and enforce exact passenger count matching from the original PNR so groups/families are never split.
* **FR-4.4 (Edge Cases & Graceful Fallbacks):**
  * **Zero Alternatives:** If no valid flights exist within 24 hours, provide refund/voucher guidance and flag the booking for human escalation.
  * **Expired Offer:** If a Duffel `offer_id` expires before confirmation, automatically re-query for the same flight. If the price, fare rules, or flight changed, nothing is booked until the passenger confirms the updated option.
  * **API Timeouts:** Handle Duffel or Gemini timeouts gracefully with fallback logging.
---

### 5. Non-Functional Requirements, Safety & Compliance

#### 5.1 Security, Privacy & PCI-DSS
* **NFR-1.1 (Zero Card Exposure):** Raw credit card numbers are never passed through LLM contexts or stored on our servers; payment tokenization and 3DS are handled directly by Duffel/Apple Pay.
* **NFR-1.2 (PII Vault & Deletion):** Passport numbers and traveler PII are encrypted at rest in Supabase, and deleted on request (one-tap deletion in Phase 2).

#### 5.2 AI Safety & Reliability
* **NFR-2.1 (Mandatory Confirmation Gate):** The agent is strictly prohibited from calling `POST /air/orders` without an explicit user confirmation of the final summary, fare rules, and all-in price.
* **NFR-2.2 (Error Handling & Human Handoff):** Full conversation and tool-call logs are recorded; transient airline inventory locks trigger automatic retries, and edge-case booking issues escalate cleanly to human support.
* **NFR-2.3 (Latency):** Flight search and True-Cost ranking responses must return within **4 seconds**.
* **NFR-2.4 (Disruption Recovery SLA & Isolation):** End-to-end disruption recovery (detection, Duffel search, True-Cost scoring, and Gemini notification generation) must complete in **< 10 seconds** (P95 latency). All persistence must remain strictly isolated to Agent 3 tables/columns without altering existing schemas.
---

### 6. Monetization Strategy & Verified Unit Economics

* **Verified Wholesale API Costs (`duffel.com/pricing`):** Duffel charges **$3.00 per confirmed order**, **1% of total order value** for managed content, and **$2.00 per paid ancillary** (bags/seats).
* **Zero-Markup Economy Base Fares:** By using Direct Card Pass-Through (`type: "card"`), airlines absorb the ~2.9% credit card processing fee, allowing us to match direct airline base fares.
* **Transparent Retail Ancillary Margins:** Standard $5–$10 retail margins on checked bags and preferred seat selection, bundled cleanly into the upfront True-Cost quote with zero checkout surprises.
* **Dynamic Premium Cabin Markups:** 2%–5% markup on Business and First Class bookings ($50–$150+ net margin per ticket).
* **High-Margin Cross-Sells:** 10%–20% partner commissions on post-flight hotel stays (Duffel Stays / LiteAPI) and roaming eSIMs (Airalo).
* **VIP Subscription Tier:** Optional $9.99/month membership for frequent flyers offering 0% markup on all cabins, priority disruption rebooking, and dedicated concierge support.

---

### 7. Implementation Roadmap (Championship-Aligned)

* **Phase 1: Round 1 Competition Prototype — WhatsApp Sandbox MVP (Initial Submission):**
  * Build the WhatsApp bot interface connected to the LLM tool-calling engine, encrypted Supabase vault, TypeScript True-Cost ranker, and **Duffel Sandbox Mode** (live API parity for search, bags, seats, PNR issuance, and simulated schedule-change webhooks).
  * Trigger a clean simulated 3DS payment confirmation link before order creation.
  * Pair the live WhatsApp demo with high-fidelity Figma UI mockups of the Phase 2 iOS app inside the pitch deck.
* **Phase 2: Tech Accelerator & Closed Beta — Native iOS Graduation (Jan–May 2027):**
  * Graduate from the text-only WhatsApp booking flow to the flagship **SwiftUI iOS TestFlight app** featuring generative flight cards, interactive seat maps, on-device passport OCR, Apple Pay, and iOS Live Activities for disruption recovery.
  * Refine bilingual Arabic/English NLU, integrate hotel/eSIM sandbox cross-sells, and validate target beta assumptions (conversion rate, latency, UX) with TestFlight beta testers.
* **Phase 3: Post-Win Incorporation & Commercial Launch (Post-May 2027):**
  * Incorporate the venture in Dubai (e.g., DIFC AI License) using championship grant support.
  * Complete Duffel and Stripe KYB/UBO verification (or partner with a licensed travel agency as an interim bridge), activate Duffel Live Mode with Direct Card Pass-Through, and launch publicly across the GCC and globally.