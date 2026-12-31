// src/services/conversationOrchestrator.ts
import type { AgentInputItem } from "@openai/agents";
import {
  runBookingAgentWithSession,
  type BookingAgentTurnResult,
} from "../agents/bookingAgent.js";
import {
  detectMessageLanguage,
  getUserMessagesNewestFirst,
  runSearchAgentTurn,
  type SearchAgentTurnResult,
} from "../agents/searchAgent.js";
import { getOrCreateSession, upsertSession } from "../config/supabase.js";
import { resolveReplyVoice } from "./arabicDialect.js";
import { ALL_TRIP_QUESTIONS, askForTripDetails, getIntro } from "./chatMessages.js";
import {
  handleDisruptionReply,
  resumeNewAlert,
  type DisruptionChatResult,
} from "./disruptionChat.js";
import {
  appendConversationTurn,
  clearConversationHistory,
  loadConversationHistory,
} from "./sessionHistory.js";
import { asksForPerson, getSupportReply } from "./support.js";
import type { AgentRole, AgentSessionState } from "../types.js";

export interface OrchestratorResult {
  reply: string;
  routedAgent: AgentRole;
  session: AgentSessionState;
  latencyMs: number;
  modelUsed?: string;
  /** True when a newer message arrived, so this reply must not be sent. */
  outdated?: boolean;
}

export interface OrchestratorDeps {
  getOrCreateSession: (phoneNumber: string) => Promise<AgentSessionState>;
  upsertSession: (session: AgentSessionState) => Promise<AgentSessionState>;
  loadHistory: (phoneNumber: string) => Promise<AgentInputItem[]>;
  appendTurn: (
    phoneNumber: string,
    role: "user" | "assistant",
    agent: AgentRole,
    content: string
  ) => Promise<void>;
  clearHistory: (phoneNumber: string) => Promise<void>;
  runSearchAgent: (
    phoneNumber: string,
    userMessage: string,
    history: AgentInputItem[]
  ) => Promise<SearchAgentTurnResult>;
  runBookingAgent: (
    session: AgentSessionState,
    userMessage: string,
    history: AgentInputItem[]
  ) => Promise<BookingAgentTurnResult>;
  handleDisruptionReply?: (
    session: AgentSessionState,
    userMessage: string
  ) => Promise<DisruptionChatResult>;
  /** Returns a reminder to add to the reply (may be empty). */
  resumeNewAlert?: (session: AgentSessionState, sinceMs: number) => Promise<string>;
}

const defaultOrchestratorDeps: OrchestratorDeps = {
  getOrCreateSession,
  upsertSession,
  loadHistory: loadConversationHistory,
  appendTurn: appendConversationTurn,
  clearHistory: clearConversationHistory,
  runSearchAgent: runSearchAgentTurn,
  runBookingAgent: (session, msg, history) =>
    runBookingAgentWithSession(session, msg, history),
  handleDisruptionReply,
  resumeNewAlert,
};

const RESET_PATTERN =
  /^(reset|restart|start over|new session|ابدأ من جديد|ابدا من جديد|إعادة|اعادة)$/i;

export function isResetMessage(message: string): boolean {
  return RESET_PATTERN.test(message.trim());
}

const EXPLICIT_NEW_SEARCH_PATTERN =
  /\b(search again|new search|find another|different flight|refresh (prices|fares|offers)|another date|change destination|fly to|flights? from)\b|(ابحث|بحث جديد|رحلة تانية|رحلة ثانية|رحله ثانيه|تحديث الأسعار|غير الوجهة|شوفلي رحلة|ابي رحلة|أبغى رحلة|عايز طيارة|عاوز طيارة|عايز رحلة)/i;

const POST_BOOKING_MANAGEMENT_PATTERN =
  /\b(my bookings?|my tickets?|my flights?|my orders?|my pnr|show (my )?(booking|ticket|flight|order|pnr)|cancel (my )?(booking|ticket|flight|order)|change (my )?(flight|date|booking|ticket)|reschedule)\b|(حجزي|حجوزاتي|تذكرتي|تذاكري|رحلتي|رحلاتي|رقم الحجز|اعرض الحجز|شوف حجزي|الغاء الحجز|إلغاء الحجز|الغي الحجز|ألغي الحجز|الغي حجزي|ألغي حجزي|الغي التذكرة|ألغي التذكرة|تعديل الحجز|تغيير موعد|تغيير تاريخ|اغير موعد|أغير موعد|اغير رحلتي|أغير رحلتي)/i;

// Only Agent 2 can correct saved traveler details
const TRAVELER_DETAILS_PATTERN =
  /\bmy (saved )?((full|first|last|family) )?(name|e-?mail|birth ?da(y|te)|date of birth|passport|nationality|details)\b|اسمي|ايميلي|إيميلي|بريدي|تاريخ ميلادي|جوازي|جنسيتي|بياناتي/i;

const BOOKING_SELECTION_PATTERN =
  /^(\s*[12]\s*|[١٢]\s*)$|\b(option|opt|choice|pick|select|book|confirm|checkout|payment|pay|link|pnr|refund|refundable|cancel|cancellation|change fee|fare rules?|proceed|take (it|option|number|the first|the second)|first one|second one|off_[a-z0-9]+)\b|(الخيار|خيار|الأول|الاول|الأولى|الاولى|الثاني|الثانى|الثانية|التانية|احجز|تأكيد|تاكيد|رابط|الدفع|شروط|استرجاع|إلغاء|الغاء|تغيير|رسوم التغيير|ابغى 1|أبغى 1|ابغى 2|أبغى 2|ابي 1|ابي 2|عايز 1|عايز 2|اختار)/i;

/**
 * Deterministic router that decides whether a WhatsApp turn belongs to
 * Agent 1 (Search & True-Cost) or Agent 2 (Booking & Safety Gate).
 */
export function decideTargetAgent(
  session: AgentSessionState,
  userMessage: string
): "search_agent" | "booking_agent" {
  const text = userMessage.trim();
  const hasRankedFlights = session.lastRankedFlights.length > 0;

  // Post-booking self-service (show booking, cancel ticket, change date) always goes to Agent 2
  if (POST_BOOKING_MANAGEMENT_PATTERN.test(text)) {
    return "booking_agent";
  }

  // Explicit request for a fresh search or route change always routes back to Agent 1
  if (EXPLICIT_NEW_SEARCH_PATTERN.test(text)) {
    return "search_agent";
  }

  if (session.savedProfile && TRAVELER_DETAILS_PATTERN.test(text)) {
    return "booking_agent";
  }

  // Direct offer ID or flight number reference from current options routes to Agent 2
  if (hasRankedFlights) {
    const normalizedUpper = text.toUpperCase();
    const mentionsKnownFlight = session.lastRankedFlights.some(
      (f) =>
        normalizedUpper.includes(f.flightNumber.toUpperCase()) ||
        text.includes(f.offerId)
    );
    if (mentionsKnownFlight || BOOKING_SELECTION_PATTERN.test(text)) {
      return "booking_agent";
    }
  }

  // Preserve active Agent 2 handoff context across follow-up turns (including cancellation confirmations)
  if (session.activeAgent === "booking_agent") {
    return "booking_agent";
  }

  return "search_agent";
}

/**
 * Orchestrates multi-turn WhatsApp conversations with Supabase session + history persistence,
 * ensuring Agent 1 -> Agent 2 handoffs never lose conversation context.
 */
export async function handleIncomingUserMessage(
  phoneNumber: string,
  userMessage: string,
  deps: OrchestratorDeps = defaultOrchestratorDeps,
  isOutdated: () => Promise<boolean> = async () => false
): Promise<OrchestratorResult> {
  const startedAt = Date.now();
  const trimmed = userMessage.trim();
  const session = await deps.getOrCreateSession(phoneNumber);

  // Explicit session reset command
  if (isResetMessage(trimmed)) {
    if (/[\u0600-\u06FF]/.test(trimmed)) session.language = "ar";
    // "reset" says nothing about the dialect, so use the messages before it
    const earlier = await deps.loadHistory(phoneNumber);
    const voice = resolveReplyVoice(session, getUserMessagesNewestFirst(earlier, trimmed));
    const reply = `${getIntro(voice)}\n\n${askForTripDetails(ALL_TRIP_QUESTIONS, voice)}`;
    session.activeAgent = "search_agent";
    session.lastSearchCriteria = null;
    session.lastRankedFlights = [];
    session.activeCheckoutSessionId = null;
    await deps.upsertSession(session);
    await deps.clearHistory(phoneNumber);
    // Kept, so the introduction is not sent again with the next reply
    await deps.appendTurn(phoneNumber, "user", "search_agent", trimmed);
    await deps.appendTurn(phoneNumber, "assistant", "search_agent", reply);

    return {
      reply,
      routedAgent: "search_agent",
      session,
      latencyMs: Date.now() - startedAt,
    };
  }

  // Answered in code, so the email is always right. The active agent keeps waiting for its answer
  if (asksForPerson(trimmed)) {
    session.language = detectMessageLanguage(trimmed, session.language);
    await deps.upsertSession(session);
    const earlier = await deps.loadHistory(phoneNumber);
    const voice = resolveReplyVoice(session, getUserMessagesNewestFirst(earlier, trimmed));
    const reply = getSupportReply(voice);
    const routedAgent = session.activeAgent;
    await deps.appendTurn(phoneNumber, "user", routedAgent, trimmed);
    await deps.appendTurn(phoneNumber, "assistant", routedAgent, reply);
    return { reply, routedAgent, session, latencyMs: Date.now() - startedAt };
  }

  // Replies to a disruption alert go to Agent 3; any other message continues below as usual
  let reminder = "";
  if (deps.handleDisruptionReply) {
    const disruption = await deps.handleDisruptionReply(session, trimmed);
    if (session.activeAgent !== disruption.nextAgent) {
      session.activeAgent = disruption.nextAgent;
      await deps.upsertSession(session);
    }
    if (disruption.handled) {
      await deps.appendTurn(phoneNumber, "user", "disruption_agent", trimmed);
      await deps.appendTurn(phoneNumber, "assistant", "disruption_agent", disruption.reply);
      return {
        reply: disruption.reply,
        routedAgent: "disruption_agent",
        session,
        latencyMs: Date.now() - startedAt,
      };
    }
    if (disruption.reply) reminder = `\n\n${disruption.reply}`;
  }

  // Call after the last session save of the turn
  const checkForNewAlert = async (latest: AgentSessionState) => {
    const note = await deps.resumeNewAlert?.(latest, startedAt);
    if (note) reminder = `\n\n${note}`;
  };

  const targetAgent = decideTargetAgent(session, trimmed);
  const history = await deps.loadHistory(phoneNumber);

  // Persist agent transition before executing turn so state stays consistent on handoff
  if (session.activeAgent !== targetAgent) {
    session.activeAgent = targetAgent;
    if (targetAgent === "search_agent") {
      session.activeCheckoutSessionId = null;
    }
    await deps.upsertSession(session);
  }

  if (targetAgent === "booking_agent") {
    const result = await deps.runBookingAgent(session, trimmed, history);
    if (!result.returnToSearch) {
      await deps.appendTurn(phoneNumber, "user", "booking_agent", trimmed);
      await deps.appendTurn(phoneNumber, "assistant", "booking_agent", result.reply);
      await checkForNewAlert(result.session);

      return {
        reply: result.reply + reminder,
        routedAgent: "booking_agent",
        session: result.session,
        latencyMs: Date.now() - startedAt,
        modelUsed: result.modelUsed,
      };
    }

    // The traveler wants other flights, so Agent 1 answers this same message
    session.activeAgent = "search_agent";
    session.activeCheckoutSessionId = null;
    await deps.upsertSession(session);
  }

  const result = await deps.runSearchAgent(phoneNumber, trimmed, history);
  // A search changes nothing, so its reply can be dropped when the traveler has written again
  if (!result.selectedFlight && (await isOutdated())) {
    await checkForNewAlert(result.session);
    return {
      reply: "",
      routedAgent: "search_agent",
      session: result.session,
      latencyMs: Date.now() - startedAt,
      outdated: true,
    };
  }
  const reply =
    history.length === 0
      ? `${getIntro(resolveReplyVoice(result.session, [trimmed]))}\n\n${result.reply}`
      : result.reply;
  if (result.selectedFlight) {
    // The traveler picked a flight with Agent 1, so their next message goes to Agent 2
    result.session.activeAgent = "booking_agent";
    await deps.upsertSession(result.session);
  }
  await deps.appendTurn(phoneNumber, "user", "search_agent", trimmed);
  await deps.appendTurn(phoneNumber, "assistant", "search_agent", reply);
  await checkForNewAlert(result.session);

  return {
    reply: reply + reminder,
    routedAgent: "search_agent",
    session: result.session,
    latencyMs: Date.now() - startedAt,
    modelUsed: result.modelUsed,
  };
}
