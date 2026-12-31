# Business Requirements Document (BRD)
## Autonomous Agentic AI Flight & Travel Concierge

---

### 1. Executive Summary

#### 1.1 Project Overview
Najm (نجم) is an AI flight assistant that works in one chat, from search to help after the booking. It finds and books flights in English and Arabic, then helps with delays, cancellations and refunds.

Round 1 runs on our **web chat** in Duffel's test mode. WhatsApp also works and is used for the team's testing. A native iOS app (SwiftUI) follows in Phase 2. Once it is ready, the app becomes the main product and web chat comes second.

#### 1.2 Vision & Value Proposition
> **Najm gives travelers their time back. Book in one chat, and if your flight is cancelled or badly delayed, Najm messages you first, finds new flights and shows your refund.**

* **Time saved:** no comparing tabs, no long forms, no waiting on hold.
* **After-sale service:** delay and cancellation alerts, rebooking and refunds in the same chat.
* **Low, visible fees:** ticket, bags and our service fee are shown together before payment.

Arabic dialects and a simple chat make Najm easy to use in the Gulf. They support the case but are not the main difference, because other companies also offer them (see the Competitor Analysis).

#### 1.3 Target Audience
* **First customer (our assumption, to check with users):** a business traveler in the UAE who books their own flights, such as the owner of a small company, a consultant or a freelancer. They fly often and have no time to compare flights or find a new one after a disruption. We do not start with employees of large companies, who often have to use their company's booking system.
* **Second:** anyone who needs a flight urgently.
* **Third:** Gulf residents who fly home a few times a year.
* **Who pays:** the traveler. The user, the buyer and the decision maker are the same person.
* **Later:** families and groups, then travelers in Saudi Arabia, Egypt and the other Gulf countries. From 2028, small companies (section 6.1).

#### 1.4 Market Opportunity

| Level | Size | Type |
| --- | --- | --- |
| **TAM:** flights sold in the Gulf and Egypt | About $13.7 billion a year for the Gulf (2025), plus Egypt | Sourced for the Gulf. We found no reliable figure for Egypt |
| **SAM:** flights booked online in the UAE, Saudi Arabia and Egypt | About $6.5 billion for the UAE and Saudi Arabia (2026), plus Egypt | Estimate from sourced figures |
| **SOM:** 10,000 bookings a month by December 2028 | About $55 million in tickets a year, 0.8% of the UAE and Saudi online market | Target |

These figures are the value of tickets sold, not our revenue. At 10,000 bookings a month, about $593,000 a year would be left for Najm before ads, salaries and hosting (section 6.2).

* **Gulf:** [Statista, 2025](https://www.statista.com/outlook/mmo/shared-mobility/flights/gcc?currency=USD).
* **UAE:** $4 billion in total and $1.9 billion online in 2026 ([VIDEC](https://videc.co/uae-air-market-valued-at-4-billion-in-2026-makemytrip-leads/)).
* **Saudi Arabia:** [$8.6 billion](https://www.webintravel.com/saudi-arabia-travel-market-projected-to-stay-resilient-amid-gcc-disruption/) sold locally in 2026. We assume 54% is online, as [in 2024](https://www.webintravel.com/saudi-arabia-online-travel-agency-ota-market-skyrockets-ota-air-gbv-hits-us1-9-billion-hotel-climbs-to-2-3-billion/), which gives about $4.6 billion.
* **Egypt:** only about [16% of ticket value](https://www.wtm.com/portfolio/en-gb/blog/press-releases/egypt-digital-transformation-and-travel-tech.html) is booked online in 2026.
* **SOM:** uses the average ticket of $455 from section 6.2.

---

### 2. Business Objectives & Success Metrics

#### 2.1 Core Objectives
* **Save time:** take a traveler from one message to a confirmed test booking with as little typing and waiting as possible. Najm's own working time was about 28 seconds in one measured booking. The airline's response time can add to this.
* **Help after the booking:** message the traveler first after a cancellation or a delay of 2 hours or more, offer up to 2 other flights, and rebook only after they confirm. In one test, rebooking took about 20 seconds after the confirmation.
* **Make refunds clear:** show the refund amount before anything is cancelled. The amount and the payment time depend on the airline.
* **Keep fees low and cover our costs:** see section 6.

#### 2.2 Target Beta Assumptions (KPIs)
*These are targets, not results. The closed beta will measure them.*

| Metric | Target | Why |
| --- | --- | --- |
| Time to choose and book a flight | At least 50% less than the traveler's usual way | The main promise. Timed with the same person and the same trip |
| Time from alert to a confirmed new flight | Under 5 minutes, including the traveler's reading time | Najm's own part took about 20 seconds in a test |
| Time from airline notice to our alert | Under 2 minutes | Needs live airline alerts (Phase 2) |
| Searches that become bookings | 8% | Online travel conversion is usually low; we expect more because there is no form |
| Bookings with an extra bag | 30% | Used in the profit estimate below |
| Bookings with disruption care | 20% | Our guess, to test with users |

---

### 3. System Architecture & Technical Scope

#### 3.1 Core Tech Stack
* **Client Interfaces (Phased Rollout):**
  * **Phase 1 — Web Chat (Round 1 Validation), with WhatsApp for team testing:** Text-driven conversational interface used to rapidly validate end-to-end LLM tool-calling, True-Cost ranking, and live Sandbox PNR issuance without frontend overhead.
  * **Phase 2 — Flagship Native iOS App (SwiftUI / TestFlight):** Replaces web chat as the primary booking interface once qualified for the accelerator. Web chat stays as the second option. Delivers a generative UI chat stream rendering inline True-Cost flight cards, interactive seat maps, on-device camera OCR for passport scanning, Apple Pay / 3DS checkout, and **iOS Live Activities** for real-time disruption alerts. *(WhatsApp may optionally be retained only as a lightweight alert bridge that deep-links directly into the iOS app.)*
* **AI & Conversational Orchestration:** LLM orchestration with structured tool-calling (OpenAI Agents SDK, with **Google Gemini** as the model for all three agents) handling bilingual (English/Arabic, including Gulf and Egyptian dialects) slot-filling, regional preference filtering, and autonomous tool execution.
* **Runtime & Hosting:** Node.js / TypeScript backend deployed as a serverless function on **Vercel** (`api/index.js`, `maxDuration: 60` seconds).
* **Flight Inventory & Ticketing Engine:** **Duffel API** (Sandbox Mode for championship/accelerator; Live Mode post-incorporation) connecting to 500+ global airlines via NDC and GDS rails.
* **User Identity, Data & Observability:** **Supabase/PostgreSQL** database (encrypted at rest by Supabase) storing passenger profiles (passport number, expiry, DOB, frequent flyer numbers) with data deletion on request, plus isolated Agent 3 operational tables: `disruption_events`, `disruption_rebookings` (attempt status, error message, `latency_ms`), and `disruption_alerts` (notification delivery/deduplication ledger with `id` and `sent_at`).
* **Payment & Settlement Layer:** **Duffel Direct Card Pass-Through** (`type: "card"` with 3D Secure sessions) so airlines absorb core card acquiring fees. A licensed payment company collects our own fee separately. *(Phase 2. Round 1 uses Duffel's test balance, so no card is charged.)*

#### 3.2 What Works in Round 1

| Works today | Comes later |
| --- | --- |
| Chat in English, Gulf, Egyptian and neutral Arabic | Voice messages, more languages |
| Search with full prices (bags and service fee included), one-way or round trip | Prayer-friendly layovers, visa hints |
| Choosing a seat on the payment page, when the airline offers seats through Duffel | Seats on more airlines |
| Business and first class: seat type and Wi-Fi shown when the airline gives them | |
| Disruption care on the payment page: no service fee on a replacement flight | Refund followed up until the airline pays |
| Booking for one adult per chat | Family bookings: several travelers, including children, in one booking |
| Payment page with a test payment and a real Duffel Sandbox booking number | Real card payments |
| Showing, changing and cancelling a booking in the chat | |
| Finding and booking another flight after a delay or cancellation, started by the simulator (with post-timeout Duffel order lookup and duplicate-booking guard) | Live monitoring of airline changes & full async background order reconciliation |
| | Invoices for business travelers |
| | The iOS app, then eSIMs |
| | Najm for small companies (test from 2028) |

#### 3.3 System Architecture Pipeline
1. **Stage 1 (Intent & Saved Details):** User sends a bilingual text prompt (voice in Phase 2) $\rightarrow$ LLM extracts IATA codes, dates, and preferences, auto-filling saved traveler details (or scanning a passport via iOS OCR in Phase 2).
2. **Stage 2 (Search & True-Cost Ranking):** Agent calls Duffel `POST /air/offer_requests` $\rightarrow$ Custom TypeScript ranking engine filters expired fares, bakes checked bag fees and layover penalties into the True Cost, and presents the top 2 matches (structured messages in Phase 1; inline SwiftUI cards in Phase 2). Regional filters (e.g., prayer-friendly layovers, visa hints) come in Phase 2.
3. **Stage 3 (Explicit Confirmation & 3DS Gate):** Agent displays the all-in price and airline cancellation/change rules, and the user can pick a seat if the airline offers it $\rightarrow$ User explicitly confirms via a simulated 3DS payment confirmation link (Phase 1) or biometric Apple Pay / live 3DS modal (Phase 2). No payment or ticketing executes without explicit approval.
4. **Stage 4 (Order & Ticketing):** Agent calls Duffel `POST /air/orders` $\rightarrow$ Official airline PNR and e-ticket are generated instantly.
5. **Stage 5 (Autonomous Disruption Recovery):** A disruption event for an issued order (sent by our simulator in Round 1; by live Duffel webhooks from Phase 2) triggers an alert (web chat, or WhatsApp in team tests, in Phase 1; iOS Live Activity in Phase 2) with a pre-staged backup flight via Duffel's order change/cancellation endpoints. Upon explicit `CONFIRM`, Agent 3 executes rebooking under a dynamic serverless time budget (`52s` within Vercel's `60s` limit), post-timeout lookup, and duplicate-prevention safeguards, recording the full audit trail in `disruption_rebookings`.

---

### 4. Functional Requirements

#### 4.1 Conversational Slot-Filling & Regional Intelligence
* **FR-1.1:** The agent must gather mandatory parameters (Origin IATA, Destination IATA, Departure Date, Cabin Class, Baggage Preference, and Passenger Details) before triggering booking endpoints.
* **FR-1.2:** The agent must support bilingual English and Arabic interactions (including Gulf dialects and mixed Arabic/English) with architecture ready to scale to additional languages.
* **FR-1.3:** The agent must support returning users by auto-filling their saved details upon confirmation, and new iOS users (Phase 2) via on-device passport camera OCR.

#### 4.2 True-Cost Flight Ranking
* **FR-2.1:** The agent must calculate upfront door-to-door pricing by incorporating mandatory checked baggage fees and taxes into the initial comparison, eliminating checkout price jumps.
* **FR-2.2:** The agent must penalize excessive layovers and support optional regional preferences (e.g., prayer-friendly transit windows, GCC visa requirement hints).

#### 4.3 Direct Booking, Seats & Changes
* **FR-3.1:** The system must issue live PNRs directly within the web chat (Phase 1) and the native iOS app (Phase 2) using Duffel's order creation endpoint.
* **FR-3.2:** The system must support self-service cancellations and itinerary changes using Duffel's order cancellation and change endpoints, surfacing airline fare rules before purchase.
* **FR-3.3:** The system must show its service fee, including $5 for each extra bag bought, in the upfront quoted price. Business and first class tickets use their own fee (section 6.1).
* **FR-3.4 (Seats):** The payment page must show the seat map when the airline offers one through Duffel. Each paid seat includes a $5 fee, stated next to the map; free seats stay free. Before booking, the system must check the seat and its price again. If either changed, nothing is booked and the traveler chooses again. If the airline offers no seats, the page must say so.
* **FR-3.5 (Seat Questions in Chat):** If a traveler asks about seats, the agent must explain that seats are chosen on the payment page and that not every airline offers them. It must never promise a seat.
* **FR-3.6 (Business & First Class):** The chat must show the seat type and Wi-Fi when the airline gives them, and the change and refund rules with their fees. It must not guess missing details, such as lounge access.
* **FR-3.7 (Disruption Care):** The payment page must offer disruption care as an option that is never selected in advance, with its price and its limits. Adding it changes the total, so the traveler must accept the new total. In business and first class it is included at no cost. The agent must never say that it added it.

#### 4.4 Proactive Disruption Recovery (Agent 3)
* **FR-4.1 (Disruption Monitoring & Thresholds):** The agent must react to every disruption event it receives for an active booking. In Round 1 these events come from the simulator; live airline monitoring starts in Phase 2. Minor delays (**< 120 minutes**) trigger silent monitoring and Supabase status logging only (no Duffel search calls or passenger alerts). Major disruptions (**≥ 120 minutes delay**, **cancellation**, or **missed connection**) immediately trigger the automated recovery pipeline.
* **FR-4.2 (True-Cost Recovery Scoring & Top-2 Ranking):** Replacement options fetched from Duffel must be scored using a passenger-impact True-Cost model before Gemini AI generates personalized reasoning and alerts:
  $$\text{True-Cost} = \Delta \text{Fare} + (\text{Arrival Delay Hours} \times \$50) + (\text{Extra Stops} \times \$75) + \text{Cabin Downgrade Penalty} + (\text{Missing Checked Bags} \times \$35 \text{ per traveler})$$
  The agent must present the top 2 alternatives, each labeled **Fastest Arrival**, **Best Value (Lowest True-Cost)** or **Most Convenient** (direct / matching airline & cabin).
* **FR-4.3 (1-Tap Rebooking, Audit Logging & Group Integrity):** Upon explicit passenger confirmation (`CONFIRM` in the chat during Phase 1), the agent must execute rebooking via Duffel (`orders.create`), issue a new PNR, log the attempt in Supabase `disruption_rebookings` (`category_label`, `status`, `error_message`, `latency_ms`, `created_at`), and enforce exact passenger count matching from the original PNR so groups/families are never split.
* **FR-4.4 (Edge Cases, Validation & Duplicate-Booking Safeguards):**
  * **Zero Alternatives:** If no valid flights exist within 24 hours, provide refund/voucher guidance and flag the booking for human escalation.
  * **Expired Offer:** If a Duffel `offer_id` expires before confirmation, automatically re-query for the same flight. If the price, fare rules, or flight changed, nothing is booked until the passenger confirms the updated option.
  * **Passenger Field Validation:** Passenger details must pass format validation (e.g., `given_name` formatting constraints required by Duffel) before order creation; confirmed non-issuing rejections (`HTTP 4xx`, i.e., `status !== null && status < 500`) log cleanly and surface retryable states (`stillOpen: true`, e.g., `DUFFEL_ORDER_FAILED`, `BOOKING_CHECK_FAILED`).
  * **Order-Creation Timeout Safety & Lookup (`ORDER_STATUS_UNKNOWN`):** Client-side `Promise.race` timeouts (`withTimeout`) throw a plain `Error` without an HTTP status and **cannot abort an in-flight HTTP request** to Duffel. On an `orders.create` timeout, the agent reserves `AFTER_ORDER_TIMEOUT_MS` (`10,500 ms`) to check Duffel for the order, persist the attempt in `disruption_rebookings`, and block a second booking attempt. If issuance remains unconfirmed, the agent **must not** instruct the passenger to retry—it closes the flow with **`ORDER_STATUS_UNKNOWN` (`stillOpen: false`)**, sends the bilingual safety message (*"We could not confirm whether your new ticket was issued. Please don't book again until our team checks it."*), and escalates for manual verification in Duffel Dashboard. *(Other terminal `stillOpen: false` states are `ALREADY_REBOOKED` and `NO_FLIGHT_LEFT`.)*
  * **Cancellation Time-Guard:** If insufficient budget remains to cancel the original order safely after rebooking (below `MIN_CANCELLATION_MS = 3,000 ms` or clamped against `REBOOKING_BUDGET_MS`), the agent skips cancellation cleanly and informs the user/team rather than risking a serverless cutoff.
  * **Gemini / Auxiliary API Timeouts:** Non-ticketing timeouts (search, offer fetch, Gemini narrative generation) must degrade gracefully with fallback messaging and logging without blocking safe recovery state transitions.
* **FR-4.5 (Service Fee on a New Flight):** With disruption care, a replacement flight has no service fee, and the care stays with the new booking. Without it, our normal service fee applies. The total with the fee must be shown in the alert and again before the traveler confirms.

---

### 5. Non-Functional Requirements, Safety & Compliance

#### 5.1 Security, Privacy & PCI-DSS
* **NFR-1.1 (Zero Card Exposure):** Raw credit card numbers are never passed through LLM contexts or stored on our servers; payment tokenization and 3DS are handled directly by Duffel/Apple Pay.
* **NFR-1.2 (Personal Data & Deletion):** Passport numbers and traveler details are stored in Supabase, which encrypts its databases at rest, and are deleted on request (one-tap deletion in Phase 2).

#### 5.2 AI Safety, Reliability & Dynamic Timeout Budgets
* **NFR-2.1 (Mandatory Confirmation Gate):** The agent is strictly prohibited from calling `POST /air/orders` without an explicit user confirmation of the final summary, fare rules, and all-in price.
* **NFR-2.2 (Error Handling, Retry Safety & Human Handoff):** Full conversation and tool-call logs are recorded. Only confirmed non-issuing failures (`stillOpen: true`: `DUFFEL_ORDER_FAILED`, `BOOKING_CHECK_FAILED`) permit retry. **Ambiguous `POST /air/orders` timeouts (`status === null` / `ORDER_STATUS_UNKNOWN`, `stillOpen: false`) must never trigger automatic retries** and must escalate cleanly for manual verification.
* **NFR-2.3 (Search Latency):** Flight search and True-Cost ranking responses must return within **4 seconds**.
* **NFR-2.4 (Disruption Detection/Alert SLA & Database Isolation):** Stage A disruption recovery (detection, Duffel search, True-Cost scoring, and Gemini notification generation—excluding final ticket issuance) targets **`SLA_TARGET_MS = 10,000 ms`** (`< 10 seconds` P95 latency). All persistence remains strictly isolated to Agent 3 tables (`disruption_events`, `disruption_rebookings`, `disruption_alerts`) without altering existing core booking schemas. `disruption_alerts` acts strictly as a sent-alert ledger (`id`, `sent_at`) governed by a **`10-minute` alert repeat window** (`ALERT_REPEAT_WINDOW_MS = 600,000 ms`); booking errors and latency diagnostics live in `disruption_rebookings`.
* **NFR-2.5 (Dynamic Rebooking Execution Budget — Vercel `60s` Limit):** Observed Duffel Sandbox `orders.create` latency ranged from **`822 ms`** to **`16,223 ms`** on confirmed orders and timed out at **`21,749 ms`** under the prior `20,000 ms` limit (with slow airlines needing up to ~`17s` to issue and failing ones responding after ~`26s`). Rather than using static worst-case timeouts, `src/agents/disruptionAgent.ts` enforces a **dynamic budget** anchored to **Vercel's `60s` `maxDuration`** (`api/index.js`):
  * **`REBOOKING_BUDGET_MS` = `52,000 ms` (`52s`):** Hard ceiling for the rebooking pipeline, reserving **`8s`** for inbound message parsing and outbound reply within the `60s` Vercel limit.
  * **`DUFFEL_ORDER_CREATE_TIMEOUT_MS` = `30,000 ms` (`30s`):** Raised from `20,000 ms`, and dynamically clamped at runtime to `min(DUFFEL_ORDER_CREATE_TIMEOUT_MS, REBOOKING_BUDGET_MS - AFTER_ORDER_TIMEOUT_MS - elapsedMs)` (i.e., `min(30s, 41.5s - elapsedMs)`). Whenever pre-order steps finish within `11.5s`, `orders.create` receives the full `30s`; otherwise, it shrinks automatically to protect the post-timeout reserve.
  * **`AFTER_ORDER_TIMEOUT_MS` = `10,500 ms` (`10.5s`):** Reserved after an `orders.create` timeout (`DUFFEL_SEARCH_TIMEOUT_MS` `5,500 ms` + `2,000 ms` buffer + `SUPABASE_WRITE_TIMEOUT_MS` `3,000 ms`) to look for the order at Duffel, save the attempt, and block a duplicate booking.
  * **`CANCELLATION_TIMEOUT_MS` = `10,000 ms` (`10s`), `MIN_CANCELLATION_MS` = `3,000 ms`:** Dynamically clamped during post-rebooking cancellation to `min(CANCELLATION_TIMEOUT_MS, REBOOKING_BUDGET_MS - SUPABASE_WRITE_TIMEOUT_MS - elapsedMs)`, always leaving `3s` inside the `52s` budget for Supabase persistence.
  * **Auxiliary Timeouts:** `DUFFEL_OFFER_GET_TIMEOUT_MS` = `3,500 ms`, `GEMINI_CALL_TIMEOUT_MS` = `3,200 ms`, `WHATSAPP_SEND_TIMEOUT_MS` = `3,000 ms`, `PENDING_DISRUPTION_TIMEOUT_MS` = `2,500 ms`, `ALERT_CLAIM_TIMEOUT_MS` = `1,500 ms`.
  * Raising `DUFFEL_ORDER_CREATE_TIMEOUT_MS` to `45s–60s` is prohibited under synchronous Vercel `maxDuration: 60s` execution unless `CONFIRM` moves to an asynchronous background queue / webhook-driven flow.

---

### 6. Business Model & Go-to-Market

#### 6.1 How Najm Earns

| Income | Price | Status |
| --- | --- | --- |
| **Service fee**, economy and premium economy, by ticket price | Up to $100: $5; up to $200: $6; up to $300: $7; up to $400: $8; up to $500: $9; up to $1,000: $18; up to $2,000: $30; above $2,000: 2% | Shown in the price today, not collected |
| **Service fee**, business and first class | 3% of the ticket, at least $25 and at most $199. Above $10,000: 2% | Shown in the price today, not collected |
| **Extra bag** | $5 for each extra bag bought, inside the service fee. The bag is shown at the airline's price | Shown in the price today, not collected |
| **Seat** | $5 for each paid seat, included in the seat price. Free seats stay free | Shown in the price today, not collected |
| **Disruption care**, optional at booking | Test price $7. Included for business and first class | Offered on the payment page today, not collected |

Up to $500, the service fee mostly covers Duffel's charge and an estimated card fee, to keep economy fares low. Profit should come from business and first class, bags, seats and disruption care. If one flight of the trip is in economy, the economy fee applies.

**Is the business and first class fee fair?** Other sellers charge [$75–$150](https://helpmyflightbooking.com/service-fees.html) or [up to $180](https://www.trippifi.com/service-fees) per ticket. Turkey's travel agency association suggests [$75–$200 for each flight](https://www.tursab.org.tr/announcements/announcement-on-the-advice-based-travel-agency-service-fee-schedule-for-2026). We found no published UAE fee for business class.

**What business and first class travelers get**

| Feature | Status |
| --- | --- |
| Change and refund rules with their fees, before paying | Works today |
| Seat type (flat bed, private suite or recliner) and Wi-Fi, when the airline gives them | Works today |
| Disruption care included | Works today |
| One small free eSIM, only for travelers who ask for it | Future, after eSIMs are a public Najm service |

**Disruption care**

| | Every traveler | With disruption care |
| --- | --- | --- |
| Message about a cancellation or a delay of 2 hours or more | Free | Free |
| Up to 2 other flights to choose from | Free | Free |
| Refund amount shown before cancelling | Free | Free |
| Service fee on the new flight | Normal service fee, shown before they confirm | None |
| Refund followed up until the airline pays | No | Planned |

A cancelled flight is not Najm's fault, and each new ticket costs us Duffel's charge. So we only drop our fee for travelers who bought disruption care or fly in business or first class. It is a service, not insurance: the traveler still pays for the new ticket, and the refund for the old one depends on the airline's rules. Hopper and flyadeal already sell disruption help as a paid extra, which suggests that travelers will pay for it. We still need to test our own price, and we must never select it for the traveler in advance.

**Future plan, not in the numbers**

* **Family bookings.** Duffel charges its $3 once for each booking, not for each traveler. A family of four with $300 tickets and a $7 fee each would leave about $12, compared with $0.48 for one traveler.
* **eSIMs.** The only extra we plan to sell. [Airalo pays partners 10%](https://partners.airalo.com/solutions/affiliates), so a $15 eSIM would earn about $1.50. Najm does not mention or offer eSIMs until they are a public service.
* **Najm for small companies (test from 2028).** Employees book in chat, a manager approves, and the company gets one invoice. Here the company pays, not the traveler.
  * **Why:** business owners who book alone today can add their team later. On Tumodo, a Dubai business travel platform, [38% of flights](https://menafn.com/1112156341/MENA-Business-Bookings-Rise-73-and-Spending-87-in-2026-as-Saudi-Arabia-Takes-the-Lead-Tumodo-Reports) are booked within three days of travel.
  * **Test:** 5 small companies, once we reach 1,500 bookings a month, with team accounts, a spending limit and payment upfront.
  * **Price to test:** Tumodo charges [$10 per air ticket](https://tumodo.io/pricing) paid in advance. At $10, a $300 ticket would leave Najm about $3.40.
  * **Risk:** [Navan](https://navan.com/pricing) is free for companies with up to 300 employees, so we must win on quick chat booking, Arabic and rebooking, not on price.
* **Larger company booking systems.** Only if a paying company asks. An app in [SAP Concur's store](https://developer.concur.com/manage-apps/app-certification.html) needs a signed agreement, a security review and approval.

#### 6.2 Cost and Profit per Booking

* **Duffel** ([prices](https://duffel.com/pricing)): $3 per order, 1% of the order value and $2 for each paid bag or seat.
* **AI:** less than $0.01 per booking (one measured booking, paid Gemini prices).
* **Card fee:** about 3% + $0.30 on the amount we charge (estimate).

Estimate for **1,000 bookings a month**: 950 economy tickets at $300, 40 business class at $2,500 and 10 first class at $7,000. How many people buy each item is our assumption.

| Item | Assumption | Left for Najm per month |
| --- | --- | --- |
| Economy service fee | $7 fee, about $6.52 of costs | $456 |
| Business and first class fee | 4% business ($75 fee) and 1% first class ($199 fee) | $2,975 |
| Extra bags | 30% of bookings buy one $50 bag | $705 |
| Seats | 20% of bookings buy one $20 seat | $530 |
| Disruption care | 5% of bookings pay $7, minus a 3% card fee | $340 |
| Rebookings without a fee | 3% of bookings with disruption care are rebooked. Duffel charges us about $6 in economy, $28 in business and $73 in first class each time | -$65 |
| **Total** | Before hosting, marketing, salaries and licences | **about $4,940** |

That is about $4.90 per booking, so about $7,400 a month at 1,500 bookings and $49,000 at 10,000, if the mix stays the same. If far fewer people buy each item (1.5% business, 0.3% first class, 15% bags, 10% seats, 2% disruption care), the total for 1,000 bookings is about $2,225.

* **Most of this profit comes from 50 premium tickets.** Without them the total is about $2,045, so we must test early whether business travelers will use Najm.
* **Some airlines are missing.** [Duffel's public list](https://duffel.com/flights/airlines) does not include Air Arabia, flynas, flyadeal or Jazeera, which matters most for economy travelers. We need a second flight supplier for them.
* **Seats depend on the airline.** In our test from Dubai, only Duffel's test airline showed seats, so real seat income could be lower.
* **Why 5% for disruption care:** in Hopper's own tests, only 1.8% to 5.6% bought paid support when they had to choose it themselves ([FTC complaint, paragraph 42](https://www.ftc.gov/system/files/ftc_gov/pdf/2323086-Complaint-Hopper.pdf)).

**Paid ads only make sense for business class travelers.** One [travel marketing guide](https://resources.rework.com/libraries/travel-tour-growth/customer-acquisition-cost-in-travel) puts a customer from paid ads at $100 to $800. At $100, about 3 business class bookings ($44 left from a $2,500 ticket) earn it back, compared with over 200 economy bookings ($0.48 left from a $300 ticket). Everyone else has to come from referrals, our own videos, communities and partners.

#### 6.3 Collecting Payments (Planned)
Payment is simulated in Round 1, so nothing is collected yet. When we go live, the airline charges the ticket to the traveler's card. [Duffel](https://duffel.com/docs/guides/collecting-and-making-payments) allows only the airline's exact price in that charge, so a licensed payment company collects our fee separately. We never see or store card numbers.

#### 6.4 Go-to-Market Plan
All budgets are estimates and all booking numbers are targets. The $4,800 until December 2027 leaves out hosting (about $105 a month), salaries, licences and building the app.

From 1,500 to 10,000 bookings a month means growing about 17% every month in 2028. At 10 flights a year each, 10,000 bookings a month needs about 12,000 regular travelers.

| When | Step | How we reach people | Budget | Done when |
| --- | --- | --- | --- | --- |
| Now to 3 Jan 2027 | 10–15 user tests | People we know who fly often from the UAE | $0 | Every tester is timed and interviewed |
| Feb–Apr 2027 | Closed beta, 200 users, test bookings only | Small business owners and consultants through LinkedIn, co-working spaces and business events, then expat communities. One referral from each tester | $300 | 200 users try it, time saved is measured, price for disruption care is chosen |
| Feb–May 2027 | Partner search | Direct contact with 20 licensed UAE travel agencies | $0 | 1 agency signs a pilot agreement |
| Jun–Aug 2027 | First real tickets with the partner | Beta users first, then the people they invite | $1,500 | 500 real bookings and live airline alerts |
| Sep–Dec 2027 | Grow in the UAE | Referral credit, short videos of real rebookings, a small test of paid ads for business class travelers | $3,000 | 1,500 bookings a month |
| 2028 | Grow with the mobile app in the UAE, Saudi Arabia and Egypt | Referrals, our own videos, and paid ads if the 2027 test earns its money back | Not set. Needs outside funding | 10,000 bookings a month by December 2028 |

**Why a partner first:** a UAE travel agency licence can need a bank guarantee. One [adviser](https://www.businessdubai.ae/blogs/travel-agency-company-setup-dubai) suggests planning for AED 100,000–200,000 for each activity, and sources disagree on the current rule, so we must confirm it with Dubai's Department of Economy and Tourism. A licensed partner lets us start without that cost. In return, the agency gets a chat service that works at any hour.

#### 6.5 User Validation (To Do)
No outside users have been interviewed yet. For each tester:

1. **Time their usual way:** ask them to find a flight, with bags, for a real trip. Stop when they reach the payment page.
2. **Time Najm:** same trip, same stopping point, at https://flynajm.vercel.app.
3. **Try a disruption:** after the test booking, use "Delay my flight" in the web chat and let them rebook.
4. **Ask:**
   * What did you do the last time your flight was delayed or cancelled? How long did it take?
   * What was confusing or missing in Najm?
   * Would you book a real ticket this way? If not, why?
   * Would you pay for disruption care? At what price is it too expensive?
5. **Write down** one quote, both times, and one thing to change.

Report the number of testers next to every result, for example "9 of 12 testers".

---

### 7. Implementation Roadmap (Championship-Aligned)

* **Phase 1: Round 1 Competition Prototype — Web Chat Sandbox MVP (Initial Submission):**
  * Build the web chat, and WhatsApp for team testing, connected to the LLM tool-calling engine, Supabase database, TypeScript True-Cost ranker, and **Duffel Sandbox Mode** (live API parity for search, bags, seats, PNR issuance, and simulated schedule-change webhooks), deployed on Vercel (`maxDuration: 60s`).
  * Trigger a clean simulated 3DS payment confirmation link before order creation.
  * Validate **Agent 3 recovery edge cases** in UAT: (1) slow-but-valid `orders.create` responses (`> 16s`, `< 30s`) succeed and log `confirmed` + `latency_ms` in `disruption_rebookings`; (2) forced timeout executes post-timeout Duffel lookup within `AFTER_ORDER_TIMEOUT_MS` and closes with `ORDER_STATUS_UNKNOWN` (`stillOpen: false`) without duplicate booking risk; (3) cancellation skips cleanly when remaining budget falls below `MIN_CANCELLATION_MS`; (4) passenger validation failures fail cleanly with explicit diagnostics (`HTTP 4xx`).
  * Pair the live web chat demo with high-fidelity Figma UI mockups of the Phase 2 iOS app inside the pitch deck.
* **Phase 2: Tech Accelerator & Closed Beta — Native iOS Graduation (Jan–May 2027):**
  * Graduate from the text-only web chat to the flagship **SwiftUI iOS TestFlight app** featuring generative flight cards, interactive seat maps, on-device passport OCR, Apple Pay, and iOS Live Activities for disruption recovery.
  * Upgrade post-booking architecture for production reliability: live Duffel webhooks, full idempotency and async background order reconciliation for slow upstream airline confirmations (decoupling `orders.create` from synchronous serverless request ceilings), and standardized alert deduplication monitoring.
  * Add invoices for business travelers before the app launches.
  * Refine bilingual Arabic/English NLU, add family bookings (several travelers in one booking), and validate target beta assumptions (conversion rate, latency, UX) with TestFlight beta testers.
* **Phase 3: Post-Win Incorporation & Commercial Launch (Post-May 2027):**
  * Add eSIMs as a public service, after the mobile app and family bookings. Then business and first class travelers can ask for one small free eSIM.
  * Incorporate the venture in Dubai (e.g., DIFC AI License) using championship grant support.
  * Complete Duffel and Stripe KYB/UBO verification (or partner with a licensed travel agency as an interim bridge), activate Duffel Live Mode with Direct Card Pass-Through, and launch in the UAE first, then in Saudi Arabia, Egypt and the other Gulf countries.
* **Phase 4: Scale (From 2028):**
  * Test Najm for small companies with 5 companies, after reaching 1,500 bookings a month and launching invoices.
  * Add a second flight supplier for the airlines missing today.
  * Connect to larger company booking systems only if a paying company asks for it.
