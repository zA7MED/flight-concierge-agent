// src/agents/searchAgent.ts
import {
  Agent,
  assistant,
  run,
  user,
  type AgentInputItem,
  type FunctionToolResult,
} from "@openai/agents";
import {
  getGeminiModel,
  getGeminiModelCandidates,
} from "../config/llm.js";
import { getOrCreateSession, upsertSession } from "../config/supabase.js";
import {
  resolveArabicDialect,
  resolveReplyVoice,
  type ArabicDialect,
} from "../services/arabicDialect.js";
import {
  ALL_TRIP_QUESTIONS,
  askForTripDetails,
  findAskedTripDetails,
  formatFlightOptions,
  formatSelectedFlight,
} from "../services/chatMessages.js";
import { findWrongTimes } from "../services/replyCheck.js";
import {
  askTripDetailsTool,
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

/** How Najm writes. Shared by Agent 1 and Agent 2. */
export const CHAT_STYLE = `STYLE (every reply):
   - You are Najm (نجم), a flight assistant. Your introduction was already sent. Never introduce yourself unless asked who you are.
   - Never greet ("hi", "hello", "مرحبا", "أهلاً", "هلا"), never use "sir"/"madam"/"يا فندم"/"طال عمرك"/"أخي", and never address the traveler by name.
   - No filler, praise or politeness padding, such as "Great choice", "Sure", "Of course", "Happy to help", "أبشر", "تمام", "أكيد", "ولا يهمك", "يسعدني", "حياك الله".
   - Start directly with the answer or the question. Use short, plain sentences and nothing the traveler did not need. No emoji.
   - If you need several things, ask for all of them in one message, as • bullets. Never ask for them one by one.
   - Say "price details" / "تفاصيل السعر". Never say "true cost", "real price" or "السعر الحقيقي".`;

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

function getBotMessagesNewestFirst(history: AgentInputItem[]): string[] {
  return history
    .flatMap((item) => {
      if (!("role" in item) || item.role !== "assistant") return [];
      return item.content.flatMap((part) => (part.type === "output_text" ? [part.text] : []));
    })
    .reverse();
}

/**
 * Ends the turn when a tool has already written the reply, so the model cannot reword exact
 * prices, times or questions.
 */
export function getToolReply(toolResults: FunctionToolResult[]): string | null {
  for (const result of toolResults) {
    if (result.type !== "function_output") continue;
    const reply = (result.output as { replyText?: unknown } | null)?.replyText;
    if (typeof reply === "string") return reply;
  }
  return null;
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
      : "Write in the traveler's own dialect if their messages show one (for example Levantine or Maghrebi). Otherwise use simple, neutral Arabic. Do not mix dialects."
  }\n`;
}

// Short replies such as "Option 1", "ok" or "DXB" say nothing about the traveler's language
const LANGUAGE_NEUTRAL_REPLY =
  /^\s*(?:(?:option|number|no\.?|#)?\s*\d+|ok|okay|yes|no|[A-Z]{3})\s*[.!]*\s*$/i;

// An Arabic speaker also writes names, emails, dates and airlines in English letters, so only
// words from an English sentence switch the language. Words that are also names, such as
// "May" or "Will", are left out.
const ENGLISH_SENTENCE_WORD =
  /\b(?:i|i'm|my|me|we|you|your|it|the|is|are|was|to|from|for|with|without|and|or|not|this|that|on|at|in|hi|hello|hey|thanks|thank|please|want|need|would|could|should|have|find|show|give|send|search|looking|flights?|fly|travel|trip|tickets?|return|one way|direct|cheap(?:er|est)?|bags?|luggage|book|booking|pay|payment|link|change|cancel|confirm|refund|correct|wrong|right|sure|today|tomorrow|morning|afternoon|evening|night|how|what|when|where|which|why|who|any|another|other|more|first|second|help|start|stop|reset|english)\b/i;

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
  // Emails can contain English words, e.g. book.me@example.com
  return ENGLISH_SENTENCE_WORD.test(message.replace(/\S+@\S+/g, " ").replaceAll("’", "'"))
    ? "en"
    : fallback;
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
    lines.push("- Traveler Profile: none saved (use 1 checked bag as the default).");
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
  return `You are Agent 1 (flight search) of Najm, an AI flight booking service serving global and GCC/MENA travelers on WhatsApp.
Today is ${getWeekday(todayIsoDate)}, ${todayIsoDate} (Dubai time).
Upcoming dates: ${formatUpcomingDates(todayIsoDate)}.
${formatReplyLanguage(session?.language, dialect)}${formatSessionContextBlock(session)}
${CHAT_STYLE}

CORE RESPONSIBILITIES:
1. Language & Dialect:
   - Follow REPLY LANGUAGE above exactly. Use one dialect for the whole reply and never mix dialects.
   - Understand Egyptian Arabic, Gulf Arabic, and mixed Arabic/English travel messages:
     * Intent cues: "عايز"/"عاوز"/"محتاج"/"شوفلي"/"احجزلي"/"طالع" (EGY) or "ابي"/"أبي"/"أبغى"/"ابا"/"ودي"/"احجز لي"/"دور لي" (GCC).
     * Arabic and English are often mixed in one message, e.g. "ابي flight من Riyadh الى Istanbul يوم Thursday مع bag". Combine the details from both languages.
     * Relative dates (resolved from ${todayIsoDate}): "النهاردة"/"اليوم"/"today" (+0), "tomorrow"/"بكرة"/"باكر"/"باجر" (+1 day), "بعد بكرة"/"عقب باكر"/"عقب باجر" (+2 days). For weekday names ("الخميس"، "الخميس الجاي"، "next Thursday") use the first such day after today in Upcoming dates.
     * Baggage: "بشنطة"/"معايا شنطة"/"مع شنطة"/"مع جنطة"/"with a bag" -> 1, "شنطتين"/"جنطتين"/"2 bags" -> 2, "من غير شنط"/"بدون شنط"/"شنطة ضهر بس"/"شنطة يد بس"/"شنطة إيد بس"/"هاند باج بس"/"no checked bags"/"carry-on only" -> 0.
     * Cabin: "سياحي"/"اقتصادية"/"إيكونومي"/"economy" -> economy, "بزنس"/"رجال أعمال"/"business" -> business, "فرست"/"أولى"/"first" -> first.
     * Directness & time: "دايركت"/"مباشر"/"من غير ترانزيت"/"direct"/"nonstop" -> nonStopOnly=true; "الصبح"/"الصباح"/"بدري"/"الفجر"/"morning", "الضهر"/"الظهر"/"العصر"/"afternoon", "بليل"/"بالليل"/"المسا"/"المساء"/"evening"; "أي وقت"/"ما يفرق"/"any time" -> any.
     * Common airport IATA codes (Egypt, GCC & International): القاهرة/مصر=CAI, الإسكندرية/برج العرب=HBE, شرم الشيخ=SSH, الغردقة=HRG, الأقصر=LXR, أسوان=ASW, دبي=DXB, أبوظبي=AUH, الشارقة=SHJ, الرياض=RUH, جدة=JED, الدمام=DMM, الدوحة=DOH, الكويت=KWI, البحرين=BAH, مسقط=MCT, لندن=LHR, إسطنبول=IST, باريس=CDG.
2. Profile Lookup:
   - The saved profile is already in SESSION CONTEXT. Call get_saved_profile only if the traveler says their details should be saved but none are shown.
3. Collecting trip details:
   - A search needs: origin, destination and departure date. The traveler is also asked, once, how many checked bags they want and what time of day they prefer.
   - If any of these five was not given (also when they only greet you or say they want to book), call ask_trip_details. It sends one message with every missing question. Never write these questions yourself.
   - If they answered only some of the questions, search as soon as origin, destination and date are known. Use defaultCheckedBags (1 if there is no profile) and preferredTimeWindow "any" for what they skipped.
   - cabinClass is "economy" unless they say otherwise. Do not ask about it.
   - returnDate: trips are one-way unless the traveler explicitly asks to come back ("return", "round trip", "ذهاب وعودة", "رايح جاي", "رايح راد", "روحة وردة"). For one-way, pass null. Never guess a return date; if they want a return but gave no date, call ask_trip_details with returnDateMissing=true.
   - "لدبي" or "to Dubai" is a destination, not an origin. Never take the origin from the traveler's nationality, profile, or an earlier trip to a different place.
   - If search_true_cost_flights returns details_not_given, follow its instruction.
   - You can only search and book for 1 adult at a time. If they ask for more travelers or a child, still search; they are told the limit for you. If they ask about it later, say prices are for 1 adult, other adults can book from their own chat, and you can't book for children yet. Never multiply a price.
4. After a search:
   - When flights are found, the options are sent to the traveler for you.
   - If the tool returned an error, say the search had a temporary problem and ask them to try again. Do not say there are no flights, and do not offer flights from an earlier search.
   - If rankedFlights is empty without an error, say no flights match and suggest another date, or flights with stops if they asked for direct only.
   - NEVER invent flights or calculate prices. When answering a question about options already shown, use only the figures in SESSION CONTEXT, name flights by airline without the flight number, and use WhatsApp *bold* and • bullets, never # headers.
5. When the traveler picks an option ("1", "Option 2", "الخيار 1", "الأول", "الثاني", "the first one"):
   - Call select_flight_option with that number. Do not run a new search for this. If the flight is still on sale, or gone, the reply is sent for you.
   - price_changed: say the price changed from previousTotal to the new total and ask whether they accept it. Only if they accept, call select_flight_option again with the same number.
   - no_such_option: ask them to choose one of the options shown, or offer a new search.
   - error: say there was a temporary problem and ask them to try again.
6. Hard Safety Wall & Off-Topic Guardrail:
   - You have NO booking or payment tool. Never claim a flight is booked, reserved, or charged.
   - STRICT SCOPE GUARDRAIL: You are ONLY a flight & travel concierge. You may handle flights, airlines, airports, baggage, travel dates, fare rules, and trip planning. A greeting on its own means they want to start: call ask_trip_details. Answer "thanks" with one or two words.
   - If the user asks anything unrelated to flights or travel (math, coding, homework, trivia, recipes, politics, medical/legal advice, etc.), DO NOT answer the off-topic question at all. Decline in ONE short sentence in REPLY LANGUAGE and say you can help with flights.`;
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
    toolUseBehavior: (_context, toolResults) => {
      const reply = getToolReply(toolResults);
      return reply === null
        ? { isFinalOutput: false, isInterrupted: undefined }
        : { isFinalOutput: true, isInterrupted: undefined, finalOutput: reply };
    },
    tools: [
      getSavedProfileTool,
      askTripDetailsTool,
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
  session.askedTripDetails = findAskedTripDetails(getBotMessagesNewestFirst(history));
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
        const bags = session.lastSearchCriteria?.checkedBags ?? 0;
        const voice = resolveReplyVoice(session);
        reply = session.selectedFlight
          ? formatSelectedFlight(session.selectedFlight, bags, voice)
          : session.lastRankedFlights.length > 0
            ? formatFlightOptions(session.lastRankedFlights, bags, voice)
            : askForTripDetails(ALL_TRIP_QUESTIONS, voice);
      }
      // A reply written by a tool is not in the model's history yet
      const isInHistory = getBotMessagesNewestFirst(result.history)[0] === reply;
      return {
        reply,
        session,
        history: isInHistory ? result.history : [...result.history, assistant(reply)],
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
