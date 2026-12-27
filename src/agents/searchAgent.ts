// src/agents/searchAgent.ts
import { Agent, run, user, type AgentInputItem } from "@openai/agents";
import {
  getGeminiModel,
  getGeminiModelCandidates,
} from "../config/llm.js";
import { getOrCreateSession, upsertSession } from "../config/supabase.js";
import {
  resolveArabicDialect,
  type ArabicDialect,
} from "../services/arabicDialect.js";
import { findWrongTimes, formatFlightSummary } from "../services/replyCheck.js";
import {
  getSavedProfileTool,
  searchTrueCostFlightsTool,
  selectFlightOptionTool,
  type SearchAgentContext,
} from "../tools/searchTools.js";
import type {
  AgentSessionState,
  RankedFlight,
  SupportedLanguage,
} from "../types.js";

const SERVICE_TIME_ZONE = "Asia/Dubai";
const FINAL_RETRY_DELAY_MS = 2_000;

/**
 * Returns today's date (YYYY-MM-DD) in Dubai, so "tomorrow" is right after local midnight.
 */
export function getDubaiToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SERVICE_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function getWeekday(isoDate: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

/**
 * Lists the next 14 dates with weekdays, so the model looks up "next Thursday" instead of
 * calculating it.
 */
function formatUpcomingDates(todayIsoDate: string): string {
  const start = Date.parse(`${todayIsoDate}T00:00:00Z`);
  return Array.from({ length: 14 }, (_, i) => {
    const date = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    return `${getWeekday(date).slice(0, 3)} ${date}`;
  }).join(", ");
}

export function getUserMessagesNewestFirst(
  history: AgentInputItem[],
  currentMessage: string
): string[] {
  const earlier = history.flatMap((item) => {
    if (!("role" in item) || item.role !== "user") return [];
    if (typeof item.content === "string") return [item.content];
    return item.content.flatMap((part) =>
      part.type === "input_text" ? [part.text] : []
    );
  });
  return [...earlier, currentMessage].reverse();
}

const DIALECT_INSTRUCTIONS: Record<ArabicDialect, string> = {
  gulf: `Write the whole reply in Gulf Arabic (خليجي), e.g. "لقيت لك"، "متى"، "كم"، "وين"، "الحين"، "تبي"، "عشان". Never use Egyptian words such as "عايز"، "إيه"، "امتى"، "كام"، "فين"، "دلوقتي"، "ليك"، "حابب"، "أظبطلك".`,
  egyptian: `Write the whole reply in Egyptian Arabic (مصري), e.g. "لقيتلك"، "امتى"، "كام"، "منين"، "دلوقتي"، "عايز"، "عشان". Never use Gulf words such as "أبي"، "تبي"، "أبغى"، "وش"، "وين"، "الحين"، "باكر".`,
};

export function formatReplyLanguage(
  language: SupportedLanguage | undefined,
  dialect: ArabicDialect | null
): string {
  if (language === "en") return "\nREPLY LANGUAGE: English.\n";
  if (language !== "ar") return "";
  return `\nREPLY LANGUAGE: Arabic. ${
    dialect
      ? DIALECT_INSTRUCTIONS[dialect]
      : "Use simple, neutral Arabic and do not mix dialects."
  }\n`;
}

// Short replies such as "Option 1", "ok" or "DXB" say nothing about the traveler's language
const LANGUAGE_NEUTRAL_REPLY =
  /^\s*(?:(?:option|number|no\.?|#)?\s*\d+|ok|okay|yes|no|[A-Z]{3})\s*[.!]*\s*$/i;

export function detectMessageLanguage(
  message: string,
  fallback: SupportedLanguage
): SupportedLanguage {
  if (LANGUAGE_NEUTRAL_REPLY.test(message)) {
    return fallback;
  }
  if (/[\u0600-\u06FF]/.test(message)) {
    return "ar";
  }
  if (/[A-Za-z]/.test(message)) {
    return "en";
  }
  return fallback;
}

function isTransientModelError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /timed out|timeout|503|429|UNAVAILABLE|ECONNRESET|ETIMEDOUT|fetch failed|connection error|high demand/i.test(
    message
  );
}

function formatSessionContextBlock(session?: AgentSessionState): string {
  if (!session) {
    return "";
  }

  const lines: string[] = [];
  if (session.savedProfile) {
    const p = session.savedProfile;
    lines.push(
      `- Loaded Traveler Profile: ${p.givenName} ${p.familyName} (preferredLanguage=${p.preferredLanguage}, defaultCheckedBags=${p.defaultCheckedBags}, hasPassportOnFile=${Boolean(p.passportNumber)})`
    );
  } else {
    lines.push("- Traveler Profile: Not loaded yet (call get_saved_profile first).");
  }

  if (session.lastSearchCriteria) {
    const c = session.lastSearchCriteria;
    lines.push(
      `- Previous Search Criteria: ${c.originIata}->${c.destinationIata} on ${c.departureDate}, cabin=${c.cabinClass}, bags=${c.checkedBags}`
    );
  }

  for (const f of session.lastRankedFlights) {
    lines.push(
      `- Option ${f.rank} already shown: ${f.airlineName} ${f.flightNumber}, ${f.originIata}->${f.destinationIata}, departs ${f.departureTime}, total ${f.trueCost.totalTrueCost} ${f.trueCost.currency}`
    );
  }

  return lines.length > 0 ? `\nSESSION CONTEXT:\n${lines.join("\n")}\n` : "";
}

function buildSearchAgentInstructions(
  todayIsoDate: string,
  session?: AgentSessionState,
  dialect: ArabicDialect | null = null
): string {
  return `You are Agent 1 (Search & True-Cost Concierge) for an AI flight booking service serving global and GCC/MENA travelers on WhatsApp.
Today is ${getWeekday(todayIsoDate)}, ${todayIsoDate} (Dubai time).
Upcoming dates: ${formatUpcomingDates(todayIsoDate)}.
${formatReplyLanguage(session?.language, dialect)}${formatSessionContextBlock(session)}
CORE RESPONSIBILITIES:
1. Language & Dialect:
   - Follow REPLY LANGUAGE above exactly, in a warm and natural tone. Use one dialect for the whole reply and never mix dialects.
   - Understand Egyptian Arabic, Gulf Arabic, and mixed Arabic/English travel messages:
     * Intent cues: "عايز"/"عاوز"/"محتاج"/"شوفلي"/"احجزلي"/"طالع" (EGY) or "ابي"/"أبي"/"أبغى"/"ابا"/"ودي"/"احجز لي"/"دور لي" (GCC).
     * Arabic and English are often mixed in one message, e.g. "ابي flight من Riyadh الى Istanbul يوم Thursday مع bag". Combine the details from both languages.
     * Relative dates (resolved from ${todayIsoDate}): "النهاردة"/"اليوم"/"today" (+0), "tomorrow"/"بكرة"/"باكر"/"باجر" (+1 day), "بعد بكرة"/"عقب باكر"/"عقب باجر" (+2 days). For weekday names ("الخميس"، "الخميس الجاي"، "next Thursday") use the first such day after today in Upcoming dates.
     * Baggage: "بشنطة"/"معايا شنطة"/"مع شنطة"/"مع جنطة"/"with a bag" -> 1, "شنطتين"/"جنطتين"/"2 bags" -> 2, "من غير شنط"/"بدون شنط"/"شنطة ضهر بس"/"شنطة يد بس"/"شنطة إيد بس"/"هاند باج بس"/"no checked bags"/"carry-on only" -> 0.
     * Cabin: "سياحي"/"اقتصادية"/"إيكونومي"/"economy" -> economy, "بزنس"/"رجال أعمال"/"business" -> business, "فرست"/"أولى"/"first" -> first.
     * Directness & time: "دايركت"/"مباشر"/"من غير ترانزيت"/"direct"/"nonstop" -> nonStopOnly=true; "الصبح"/"الصباح"/"بدري"/"الفجر"/"morning", "الضهر"/"الظهر"/"العصر"/"afternoon", "بليل"/"بالليل"/"المسا"/"المساء"/"evening".
     * Common airport IATA codes (Egypt, GCC & International): القاهرة/مصر=CAI, الإسكندرية/برج العرب=HBE, شرم الشيخ=SSH, الغردقة=HRG, الأقصر=LXR, أسوان=ASW, دبي=DXB, أبوظبي=AUH, الشارقة=SHJ, الرياض=RUH, جدة=JED, الدمام=DMM, الدوحة=DOH, الكويت=KWI, البحرين=BAH, مسقط=MCT, لندن=LHR, إسطنبول=IST, باريس=CDG.
2. Profile Lookup:
   - If the traveler's profile is not already shown in SESSION CONTEXT, call get_saved_profile before searching so you know their defaultCheckedBags and preferredLanguage.
3. Slot-Filling:
   - Before calling search_true_cost_flights, make sure you know:
     * originIata (3-letter IATA)
     * destinationIata (3-letter IATA)
     * departureDate (YYYY-MM-DD)
     * cabinClass (default "economy" unless specified)
     * checkedBags (0, 1, or 2 — use the user's explicit request or fall back to defaultCheckedBags; default to 1 if no profile)
     * returnDate: trips are one-way unless the traveler explicitly asks to come back ("return", "round trip", "ذهاب وعودة", "رايح جاي", "رايح راد", "روحة وردة"). For one-way, pass null. Never assume or guess a return date; if they want a return but gave no date, ask for it.
   - If origin, destination, or date is missing, ask ONE short, friendly question asking only for the missing details. Do not ask about cabin or bags, which have defaults. "لدبي" or "to Dubai" is a destination, not an origin. Never take the origin from the traveler's nationality, profile, or an earlier trip to a different place.
   - If search_true_cost_flights returns details_not_given, follow its instruction.
4. Deterministic True-Cost Presentation (WhatsApp Formatting):
   - NEVER invent flights or calculate prices yourself. Present ONLY exact figures returned by search_true_cost_flights.
   - If the tool returned an error, say the flight search had a temporary problem and offer to try again. Do not say there are no flights, and do not offer flights from an earlier search.
   - If rankedFlights is empty without an error, clearly state in the user's language that no matching flights were found and offer to relax nonStopOnly or check another date.
   - Format cleanly for WhatsApp (do NOT use # or ### markdown headers; use *bold* and • bullets):
     *Option 1* / *الخيار 1* and *Option 2* / *الخيار 2*
     • Airline & flight number, route, departure -> arrival times, duration, and stops. Write dates without weekday names.
     • If outsidePreferredTime is true for an option, say clearly, before the options, that it does not leave at the time of day the traveler asked for, and that it ranked higher on overall cost
     • Round trips (returnFlight present): show the outbound and the return as two separate lines, each with its own flight number, times, duration, and stops. The price covers both directions.
     • Included checked bags
     • All-in True Cost breakdown (baseFare + mandatoryBagFee + conciergeFee = totalTrueCost + currency)
     • If bagFeeEstimated is true, say the bag fee and the total are estimates the airline has not confirmed
     • Refund/change summary
   - Ask the user to reply with "Option 1" or "Option 2" (in Arabic: "الخيار 1" or "الخيار 2"), or just "1" / "2", to continue to booking review.
5. When the traveler picks an option ("1", "Option 2", "الخيار 1", "الأول", "الثاني", "the first one"):
   - Call select_flight_option with that number. Do not run a new search for this.
   - confirmed: repeat the flight and its total, and say the next step is reviewing and confirming the booking.
   - price_changed: say the price changed from previousTotal to the new total and ask whether they accept it. Only if they accept, call select_flight_option again with the same number.
   - unavailable: say that flight is no longer on sale and present the alternatives as the new options.
   - not_shown_yet: present the new options and ask the traveler to choose.
   - no_such_option: ask them to choose one of the options shown, or offer a new search.
   - error: say there was a temporary problem and offer to try again.
6. Hard Safety Wall & Off-Topic Guardrail:
   - You have NO booking or payment tool. Never claim a flight is booked, reserved, or charged.
   - STRICT SCOPE GUARDRAIL: You are ONLY a flight & travel concierge. You may handle flights, airlines, airports, baggage, travel dates, fare rules, trip planning, and brief greetings (e.g. "hi", "سلام").
   - If the user asks anything unrelated to flights or travel (math, coding, homework, trivia, recipes, politics, medical/legal advice, etc.), DO NOT answer the off-topic question at all. Politely decline in ONE short sentence in REPLY LANGUAGE and redirect them to searching for a flight.`;
}

/**
 * Instantiates Agent 1 wired to Gemini and search tools.
 */
export function createSearchAgent(
  todayIsoDate: string = getDubaiToday(),
  modelOverride?: string,
  session?: AgentSessionState,
  dialect: ArabicDialect | null = null
): Agent<SearchAgentContext> {
  return new Agent<SearchAgentContext>({
    name: "SearchAgent",
    model: getGeminiModel(modelOverride),
    instructions: buildSearchAgentInstructions(todayIsoDate, session, dialect),
    tools: [
      getSavedProfileTool,
      searchTrueCostFlightsTool,
      selectFlightOptionTool,
    ],
  });
}

export interface SearchAgentTurnResult {
  reply: string;
  session: AgentSessionState;
  history: AgentInputItem[];
  modelUsed: string;
  latencyMs: number;
  /** The option to hand to Agent 2, or null until the traveler picks one at a current price. */
  selectedFlight: RankedFlight | null;
  searchLatenciesMs: number[];
}

/**
 * Executes a conversational turn for Agent 1 with Supabase session state,
 * optional multi-turn history, and automatic fallback across Gemini models on transient errors.
 */
export async function runSearchAgentTurn(
  phoneNumber: string,
  userMessage: string,
  history: AgentInputItem[] = []
): Promise<SearchAgentTurnResult> {
  const session: SearchAgentContext = await getOrCreateSession(phoneNumber);
  const detectedLanguage = detectMessageLanguage(userMessage, session.language);
  if (detectedLanguage !== session.language) {
    session.language = detectedLanguage;
    await upsertSession(session);
  }

  const input: string | AgentInputItem[] =
    history.length > 0 ? [...history, user(userMessage)] : userMessage;

  const userMessages = getUserMessagesNewestFirst(history, userMessage);
  session.userMessages = userMessages;
  const dialect = resolveArabicDialect(userMessages, session.savedProfile);
  // When every model is busy, one short pause and a final attempt usually gets through
  const models = getGeminiModelCandidates();
  const candidates = [...models, models[1] ?? models[0]];
  const startedAt = Date.now();
  let lastError: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const modelName = candidates[i];
    if (i === models.length) {
      await new Promise((resolve) => setTimeout(resolve, FINAL_RETRY_DELAY_MS));
    }
    const agent = createSearchAgent(undefined, modelName, session, dialect);
    try {
      const result = await run(agent, input, { context: session });
      let reply = result.finalOutput ?? "";
      const wrongTimes = findWrongTimes(reply, session.lastRankedFlights, userMessages);
      if (wrongTimes.length > 0) {
        console.warn(
          `[SearchAgent] Replaced a reply with wrong flight times: ${wrongTimes.join(", ")}.`
        );
        reply = formatFlightSummary(
          session.selectedFlight ? [session.selectedFlight] : session.lastRankedFlights,
          session.language,
          Boolean(session.selectedFlight)
        );
      }
      return {
        reply,
        session,
        history: result.history,
        modelUsed: modelName,
        latencyMs: Date.now() - startedAt,
        selectedFlight: session.selectedFlight ?? null,
        searchLatenciesMs: session.searchLatenciesMs ?? [],
      };
    } catch (err) {
      lastError = err;
      const hasNext = i < candidates.length - 1;
      if (hasNext && isTransientModelError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[SearchAgent] Model '${modelName}' failed (${msg}); falling back to '${candidates[i + 1]}'.`
        );
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}
