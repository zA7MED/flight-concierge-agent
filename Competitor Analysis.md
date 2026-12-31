# Najm (نجم): Competitor Analysis & Business Case

Checked on 30 December 2026. Each number is marked as **sourced**, **tested** (our own test) or **estimate** (our assumption).

---

### 1. Our Position

> **Najm gives travelers their time back. Book in one chat, and if your flight is cancelled or badly delayed, Najm messages you first, finds new flights and shows your refund.**

Many products help people find or book a flight. We compete on what happens next:

1. **Time saved:** no comparing tabs, no long forms, no waiting on hold.
2. **Help after booking:** delay and cancellation alerts, rebooking and refunds in the same chat.
3. **Low, visible fees:** the full price, bags and our fee included, before the traveler pays.

Arabic (Gulf, Egyptian and neutral) and WhatsApp make this easy to use here. They support our case but are not our main difference, because Almosafer already offers both.

**What is simulated today:** delay and cancellation alerts start from our simulator, bookings run in Duffel's test system, and no card is charged. Live airline alerts come in Phase 2.

---

### 2. The Problem

* **Booking takes time.** Travelers spend an average of 303 minutes on travel content in the 45 days before booking a trip (sourced: [Expedia Group, 2023](https://partner.expediagroup.com/en-us/resources/blog/path-to-purchase-insights), seven countries, the whole trip and not only the flight).
* **Disruption is worse.** Weeks into the March 2026 Gulf airspace closures, tens of thousands of passengers were still stranded. Some described hours on hold, repeated cancellations and airlines that failed to rebook them (sourced: [Bloomberg report in China Daily](https://www.chinadailyhk.com/article/631071)).
* **Refunds get stuck between companies.** In the UAE, a refund for a ticket booked through an agent must usually be processed by that agent (sourced: Gulf News guidance of 11 May 2026, [quoted here](https://www.bearingnorthai.com/blog/flight-disruptions-uae-travel-agency-whatsapp)). Good after-sale service is therefore part of the job, not an extra.

---

### 3. Time Saved

| Task | Today | With Najm | Evidence for Najm |
|---|---|---|---|
| Find and book a flight | 303 minutes of travel content before booking a trip | About 28 seconds of Najm working time, plus the traveler's own typing and reading | Tested once, Duffel Sandbox |
| Get a new flight after a cancellation | Hours on hold for some passengers in March 2026 | About 20 seconds after the traveler confirms | Tested once, Duffel Sandbox, simulated cancellation |
| Know the refund for the old ticket | Contact the airline or agent | Amount shown in the chat before anything is cancelled | Tested, Duffel Sandbox. The money itself depends on the airline. For round trips, Najm keeps the old ticket so the return flight is not lost |

These rows do not measure exactly the same thing, so we must not say "Najm saves five hours". The user tests (BRD section 6.5) will time the same task with and without Najm. Use that number in the pitch.

---

### 4. Competitors

#### 4.1 The three that matter most

| Product | Strengths | Where Najm differs |
|---|---|---|
| **Almosafer** (Saudi Arabia) | Large, trusted brand. Search in plain Arabic or English. WhatsApp, where AI agents work beside staff, brings up to 10% of daily bookings ([Arab News](https://www.arabnews.jp/en/business/world-tourism-day-2026-how-ai-is-transforming-saudi-arabias-tourism-experience-3000396)) | Najm starts the conversation when a flight fails and rebooks in the same chat. We found no public evidence that Almosafer does this, which is not proof that it doesn't |
| **Hopper** (disruption assistance) | Sells paid rebooking help, up to $2,000 per traveler on any airline ([Hopper](https://help.hopper.com/en_us/premium-disruption-assistance-ByKnGtdKD.md)). The Saudi airline flyadeal sells it too ([flyadeal](https://flyadeal-faq.hts.hopper.com/en_us/what-is-premium-disruption-assistance-HJmnapIExg.md)). It also has an AI agent for airlines and travel companies, by voice and chat ([HTS Assist](https://ciodive.com/press-release/20251001-hts-hopper-technology-solutions-unveils-new-generative-ai-travel-agent-h-1)) | flyadeal customers get an email with a link to a portal. Najm handles it inside the chat where the trip was booked. Hopper pays for the new ticket and Najm does not |
| **Mindtrip Flights** (US) | Search, compare and pay in one chat, with Sabre inventory and PayPal ([Skift](https://skift.com/2026/05/06/sabre-mindtrip-paypal-launch-agentic-ai-travel-booking/)) | Najm works on WhatsApp, in Arabic dialects, and continues after the booking |

Hopper is useful evidence for us: travel companies already sell disruption help as a paid extra, including in our region.

#### 4.2 Others to know

* **MakeMyTrip:** the largest online travel agency for flights in the UAE, with a projected 43% share in 2026 ([Khaleej Times](https://www.khaleejtimes.com/uae-online-travel-bookings-to-top-50-by-2030-as-market-rebounds)).
* **SriLankan Airlines LIA:** full booking in chat, for one airline ([CodeGen](https://codegen.co.uk/blog/from-conversation-to-confirmation-powering-the-future-of-fully-bookable-travel-chatbots)).
* **Navan Edge:** AI assistant backed by human agents ([Navan](https://navan.com/blog/what-is-ai-travel-agent)).
* **Wego, Skyscanner, Google Flights:** strong for comparing prices.

#### 4.3 Claims we should not make

* "Others recommend, we complete the booking": Mindtrip and SriLankan Airlines already complete bookings in chat.
* "The first" or "the only" Arabic or WhatsApp travel agent.
* Telegram, automatic check-in or an "encrypted passport vault": not built.
* "Choose your seat on any airline": Najm shows seats only when the airline offers them through Duffel.

---

### 5. Feature Comparison

| | Price comparison sites | Online travel agencies | Najm today | Najm later |
|---|---|---|---|---|
| **Where** | Web and app | Web and app | WhatsApp and web chat | iOS app |
| **Booking** | Usually on another site | On their site | In the chat, with a payment page (test mode) | Real payments |
| **Price shown** | Fare first | Fare, extras often added later | Ticket, bags, seats (when the airline offers them) and our fee together | One total for a whole family |
| **Flight cancelled** | Contact the airline | Contact support or the airline | Alert, up to 2 new flights, rebooking in the chat (simulated alerts) | Live airline alerts |
| **Refund** | Contact the airline | Request through the agency | Amount shown before cancelling, then cancelled in the chat | Follow-up until the money arrives |

---

### 6. How Najm Earns

Full numbers are in BRD section 6. In short:

1. **Service fee:** $5 to $9 on tickets up to $500, which mostly covers our costs. More on expensive tickets.
2. **Extra bags:** $5 for each extra bag bought, shown inside the service fee.
3. **Business and first class:** 3% of the ticket, at least $25 and at most $199 (2% above $10,000).
4. **Seats:** $5 for each paid seat.
5. **Disruption care:** an optional extra on the payment page, with a test price of $7. Included for business and first class. With it, a replacement flight has no service fee; without it, the normal fee applies.

Low economy fees bring travelers in. Business and first class, bags and seats are where most of the profit should come from. Family bookings and eSIMs come later.

---

### 7. Our Advantage

Booking in chat can be copied. What is harder to copy is the full service around one trip: the same chat that booked the ticket knows the traveler, sees the problem, finds the next flight, prevents a double booking and shows the refund. Our next advantage must come from real use: measured time saved, happy travelers after a disruption, and a licensed partner in the UAE.
