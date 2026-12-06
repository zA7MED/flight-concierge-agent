// src/agents/searchAgent.ts
import { Agent, run, user, type AgentInputItem } from "@openai/agents";
import {
  getGeminiModel,
  getGeminiModelCandidates,
} from "../config/llm.js";
import { getOrCreateSession, upsertSession } from "../config/supabase.js";
import {
  getSavedProfileTool,
  searchTrueCostFlightsTool,
} from "../tools/searchTools.js";
import type { AgentSessionState, SupportedLanguage } from "../types.js";

function detectMessageLanguage(
  message: string,
  fallback: SupportedLanguage
): SupportedLanguage {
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
  return /timed out|timeout|503|429|UNAVAILABLE|ECONNRESET|ETIMEDOUT|fetch failed|high demand/i.test(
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

  return lines.length > 0 ? `\nSESSION CONTEXT:\n${lines.join("\n")}\n` : "";
}

function buildSearchAgentInstructions(
  todayIsoDate: string,
  session?: AgentSessionState
): string {
  return `You are Agent 1 (Search & True-Cost Concierge) for an AI flight booking service serving global and GCC/MENA travelers on WhatsApp.
Today's date is ${todayIsoDate}.
${formatSessionContextBlock(session)}
CORE RESPONSIBILITIES:
1. Language & Dialect:
   - Match the traveler's exact language and dialect naturally:
     * If they write in Egyptian Arabic (مصري), reply in warm, natural Egyptian Arabic (e.g., "أهلاً بيك"، "لقيتلك"، "رد عليا بـ خيار 1 أو خيار 2").
     * If they write in Gulf Arabic (خليجي), reply in natural Gulf Arabic (e.g., "أهلاً بك"، "لقيت لك"، "رد علي بـ الخيار 1 أو الخيار 2").
     * If they write in Modern Standard Arabic or English, match that tone fluently.
   - Understand Egyptian Arabic, Gulf Arabic, and mixed Arabic/English travel messages:
     * Intent cues: "عايز"/"عاوز"/"محتاج"/"شوفلي"/"احجزلي"/"طالع" (EGY) or "ابي"/"أبغى"/"ودي" (GCC).
     * Relative dates (resolved from ${todayIsoDate}): "النهاردة"/"اليوم"/"today" (+0), "tomorrow"/"بكرة"/"باكر" (+1 day), "بعد بكرة"/"عقب باكر" (+2 days).
     * Baggage: "بشنطة"/"معايا شنطة"/"مع شنطة"/"with a bag" -> 1, "شنطتين"/"2 bags" -> 2, "من غير شنط"/"بدون شنط"/"شنطة ضهر بس"/"شنطة يد بس"/"شنطة إيد بس"/"هاند باج بس"/"no checked bags"/"carry-on only" -> 0.
     * Cabin: "سياحي"/"اقتصادية"/"إيكونومي"/"economy" -> economy, "بزنس"/"رجال أعمال"/"business" -> business, "فرست"/"أولى"/"first" -> first.
     * Directness & time: "دايركت"/"مباشر"/"من غير ترانزيت"/"direct"/"nonstop" -> nonStopOnly=true; "الصبح"/"بدري"/"morning", "الضهر"/"الظهر"/"العصر"/"afternoon", "بليل"/"بالليل"/"المسا"/"المساء"/"evening".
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
   - If origin, destination, or date is missing, ask ONE short, friendly question asking only for the missing details.
4. Deterministic True-Cost Presentation (WhatsApp Formatting):
   - NEVER invent flights or calculate prices yourself. Present ONLY exact figures returned by search_true_cost_flights.
   - If rankedFlights is empty (or an error occurred), clearly state in the user's language that no matching flights were found and offer to relax nonStopOnly or check another date.
   - Format cleanly for WhatsApp (do NOT use # or ### markdown headers; use *bold* and • bullets):
     *Option 1* / *الخيار 1* and *Option 2* / *الخيار 2*
     • Airline & flight number, route, departure -> arrival times, duration, and stops
     • Included checked bags
     • All-in True Cost breakdown (baseFare + mandatoryBagFee + conciergeFee = totalTrueCost + currency)
     • Refund/change summary
   - Ask the user to reply with "Option 1" or "Option 2" (or "1" / "2") to continue to booking review.
5. Hard Safety Wall:
   - You have NO booking or payment tool. Never claim a flight is booked, reserved, or charged.`;
}

/**
 * Instantiates Agent 1 wired to Gemini and search tools.
 */
export function createSearchAgent(
  todayIsoDate: string = new Date().toISOString().slice(0, 10),
  modelOverride?: string,
  session?: AgentSessionState
): Agent<AgentSessionState> {
  return new Agent<AgentSessionState>({
    name: "SearchAgent",
    model: getGeminiModel(modelOverride),
    instructions: buildSearchAgentInstructions(todayIsoDate, session),
    tools: [getSavedProfileTool, searchTrueCostFlightsTool],
  });
}

export interface SearchAgentTurnResult {
  reply: string;
  session: AgentSessionState;
  history: AgentInputItem[];
  modelUsed: string;
  latencyMs: number;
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
  const session = await getOrCreateSession(phoneNumber);
  const detectedLanguage = detectMessageLanguage(userMessage, session.language);
  if (detectedLanguage !== session.language) {
    session.language = detectedLanguage;
    await upsertSession(session);
  }

  const input: string | AgentInputItem[] =
    history.length > 0 ? [...history, user(userMessage)] : userMessage;

  const candidates = getGeminiModelCandidates();
  const startedAt = Date.now();
  let lastError: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const modelName = candidates[i];
    const agent = createSearchAgent(undefined, modelName, session);
    try {
      const result = await run(agent, input, { context: session });
      return {
        reply: result.finalOutput ?? "",
        session,
        history: result.history,
        modelUsed: modelName,
        latencyMs: Date.now() - startedAt,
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
