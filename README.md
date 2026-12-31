# Najm (نجم): a flight assistant on WhatsApp

Najm saves travelers time, before and after they book. Find and book a flight in one WhatsApp chat, in English or Arabic (Gulf, Egyptian and neutral), with the full price shown before you pay. If your flight is cancelled or delayed by 2 hours or more, Najm writes to you first, offers other flights and shows your refund before anything is cancelled.

**Try it in your browser:** https://flynajm.vercel.app ([status](https://flynajm.vercel.app/health))

> This is a test version. Flights and booking numbers come from the Duffel Sandbox, and no real card is charged.

## What it does

- **Search:** reads a normal message such as "ابي رحلة من دبي للندن بكرة الصبح مع شنطة" and shows the 2 best flights by full price, stops and time.
- **Book:** collects the traveler's details in the chat, lets them correct mistakes, and sends a payment link. On that page they can also choose a seat, if the airline offers seats through Duffel, and add disruption care ($7, included in business and first class). The booking number arrives on WhatsApp.
- **Business and first class:** shows the seat type and Wi-Fi when the airline gives them.
- **Manage:** shows, changes or cancels a booking in the chat.
- **Recover:** after a long delay or a cancellation, offers up to 2 other flights and rebooks after the traveler confirms.

## How it works

| Agent | Job | Main file |
| --- | --- | --- |
| Agent 1 | Understands the trip and searches | `src/agents/searchAgent.ts` |
| Agent 2 | Checks the fare rules, traveler details and payment link | `src/agents/bookingAgent.ts` |
| Agent 3 | Handles delays and cancellations | `src/agents/disruptionAgent.ts` |

**The AI cannot buy a ticket or charge anyone.** It has no booking tool. A booking starts only when a person taps "Confirm & Pay" on the payment page, or replies "confirm" to another flight after a delay. Code then checks the price again and books.

**The AI does not do the maths.** Prices, bag fees and ranking are calculated in code (`src/services/trueCostRanker.ts`), and flight options are written by code, so the AI cannot change a price or a time.

Built with TypeScript, Express, the OpenAI Agents SDK with Google Gemini, Duffel, Supabase, the WhatsApp Cloud API and Vercel.

## Limits in this version

- Seats: of the five web chat airlines, only Duffel Airways showed seats on Dubai flights in our tests. For the others, the page tells travelers to ask at check-in. A chosen seat does not move to a replacement flight.
- One adult per booking. Najm says so when someone asks for more travelers or a child.
- Delays and cancellations are started from the simulator page, or with "Delay my flight" in the web chat. Airline changes are not monitored live yet.
- WhatsApp's test number only answers phones registered with it (up to 5). Everyone else can use the web chat page, which runs the same agents.
- The web chat accepts 8 messages a minute per chat, and only runs with a Duffel test key.
- The web chat shows five airlines (British Airways, Iberia, Lufthansa, Air India and Duffel Airways), because most others cannot issue tickets in Duffel's test mode. The list is in `src/config/webChat.ts`. Agent 3 also never offers Emirates as a replacement flight, on WhatsApp too, for the same reason.
- WhatsApp only delivers a delay alert if the traveler wrote to Najm in the last 24 hours.

## Run it locally

You need Node.js 22 or newer, and free accounts for Google AI Studio, Duffel, Supabase and, for real messages, Meta.

1. Install the packages: `npm install`
2. Copy `.env.example` to `.env` and fill in your keys. Never commit `.env`.
3. In the Supabase SQL editor, run these files in this order:
   1. `supabase/schema.sql`
   2. `supabase/agent2_session_history_migration.sql`
   3. `supabase/agent3_disruption_migration.sql`
   4. `supabase/rls_hardening_migration.sql` (last, because it locks all the tables)
4. Start the server: `npm run dev`
5. Open http://localhost:3000/chat. Payment links use `BASE_URL`, so set it to `http://localhost:3000`.

To try a delay, open `/simulator.html` and enter your `DISRUPTION_API_KEY`.

## Tests

These run without any keys:

```
npm run typecheck
npm run test:evidence
npm run test:chat
npm run test:webchat
npm run test:limits
npm run test:reply
npm run test:safety
npm run test:booking
npm run test:disruption
npm run test:language
npm run test:ranker
npm run test:refresh
```

To test replies to a disruption alert on your own computer, start the server with `npm run dev`, then run this in a second window (Windows). It makes Duffel test bookings, and with real WhatsApp keys the messages also reach that phone:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/test-disruption-chat.ps1 -Phone +9715XXXXXXXX
```

These use the real Gemini, Duffel and Supabase accounts. Gemini's free plan allows about 15 requests a minute, so run them one at a time:

```
npm run eval:search
npm run test:evals:booking -- --live
```

The scenarios are in `evals/test_cases.json`.

## More

- [Roadmap and architecture](Roadmap.md)
- [Business requirements](Business%20Requirement%20Document.md)
- [Competitor analysis](Competitor%20Analysis.md)
