// src/services/disruptionChat.ts
import {
  confirmDisruptionRebooking,
  describeRebookingFee,
  fetchDisruptionEventById,
  quoteOldTicketRefund,
  saveUpdatedOptions,
  type ConfirmRebookingResult,
  type OldTicketPlan,
  type RecoveryOption,
  type StoredDisruptionRecord,
} from "../agents/disruptionAgent.js";
import { getBookedOrderById } from "../config/supabase.js";
import type { AgentRole, AgentSessionState, SupportedLanguage } from "../types.js";
import { formatAmount, getRebookingTotal } from "./disruptionCare.js";
import { describeFareRules } from "./chatMessages.js";
import { SUPPORT_EMAIL } from "./support.js";
import {
  clearPendingDisruption,
  getAgentBeforeAlert,
  getPendingDisruptionId,
  hasNewPendingDisruption,
  setActiveAgent,
} from "./pendingDisruption.js";

export interface DisruptionChatResult {
  handled: boolean; // false: another agent must answer this message
  reply: string; // When not handled, a reminder to add to the other agent's answer (may be empty)
  nextAgent: AgentRole;
}

const SHOW_OPTIONS_PATTERN =
  /\b(replacements?|rebook(ing)?)\b|بدائل|الرحلات البديلة|الرحلة البديلة/i;
const DISMISS_PATTERN =
  /^(cancel|stop|no|no thanks|nevermind|never mind|skip|ignore|إلغاء|الغاء|لا|لا شكرا|تجاهل|خلاص)$/i;
const CONFIRM_PATTERN =
  /^(confirm|yes|yes confirm|ok|okay|proceed|accept|book|book it|confirm rebooking|نعم|اكد|أكد|تأكيد|تاكيد|تم|موافق|ابشر|احجز|يلا)$/i;

const PASSENGER_FIELDS_AR: Record<string, string> = {
  title: "اللقب",
  givenName: "الاسم الأول",
  familyName: "اسم العائلة",
  dateOfBirth: "تاريخ الميلاد",
  email: "الإيميل",
  phoneNumber: "رقم الجوال",
  passportNumber: "رقم الجواز",
  passportExpiry: "تاريخ انتهاء الجواز",
  nationality: "الجنسية",
};
const PASSENGER_FIELDS_EN: Record<string, string> = {
  title: "title",
  givenName: "first name",
  familyName: "family name",
  dateOfBirth: "date of birth",
  email: "email",
  phoneNumber: "phone number",
  passportNumber: "passport number",
  passportExpiry: "passport expiry date",
  nationality: "nationality",
};

function normalizeReply(message: string): string {
  return message
    .replace(/[١٢]/g, (digit) => (digit === "١" ? "1" : "2"))
    .replace(/[*.!،,؟?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The language of this message, or of the alert when the message is only a number. */
export function getReplyLanguage(message: string, alert: string | null): SupportedLanguage {
  if (/[\u0600-\u06FF]/.test(message.replace(/[٠-٩]/g, ""))) return "ar";
  if (/\b[a-z]{2,}\b/i.test(message)) return "en";
  return /[\u0600-\u06FF]/.test(alert ?? "") ? "ar" : "en";
}

export function pickOption(options: RecoveryOption[], text: string): RecoveryOption | null {
  const compact = text.replace(/\s+/g, "").toUpperCase();
  const byFlight = options.filter((o) =>
    compact.includes(o.flightNumber.replace(/\s+/g, "").toUpperCase())
  );
  if (byFlight.length === 1) return byFlight[0];

  const wantsFirst = /^1$|\boption 1\b|\b(the )?first (one|option)\b|(خيار|رقم) 1(?!\d)|الخيار الأول|الخيار الاول|^(الأول|الاول)$/i.test(text);
  const wantsSecond = /^2$|\boption 2\b|\b(the )?second (one|option)\b|(خيار|رقم) 2(?!\d)|الخيار الثاني|^(الثاني|الثانى)$/i.test(text);
  if (wantsFirst === wantsSecond) return null;
  return options[wantsFirst ? 0 : 1] ?? null;
}

function describeRules(option: RecoveryOption, lang: SupportedLanguage): string {
  return describeFareRules(option.fareRules, lang);
}

function describeOldTicket(plan: OldTicketPlan, lang: SupportedLanguage): string {
  const ar = lang === "ar";
  switch (plan.kind) {
    case "refund":
      return ar
        ? `إذا أكدت، نلغي تذكرتك القديمة ويرجع لك ${plan.amount} ${plan.currency}.`
        : `If you confirm, we also cancel your old ticket and you get ${plan.amount} ${plan.currency} back.`;
    case "no_refund":
      return ar
        ? "لن نلغي تذكرتك القديمة لأن إلغاءها الآن يرجع لك 0. اسأل شركة الطيران عن استرداد كامل بسبب تغيير الرحلة."
        : "We won't cancel your old ticket, because cancelling it now would refund 0. Ask the airline about a full refund for the disruption.";
    case "has_return_flight":
      return ar
        ? "لن نلغي تذكرتك القديمة لأن فيها رحلة العودة. تواصل مع شركة الطيران حتى تبقى رحلة العودة محجوزة."
        : "We won't cancel your old ticket, because it includes your return flight. Contact the airline to keep that flight active.";
    case "unavailable":
      return ar
        ? "لن نلغي تذكرتك القديمة لأننا لم نتمكن من معرفة مبلغ الاسترداد. يمكنك طلب إلغائها لاحقاً."
        : "We won't cancel your old ticket, because we couldn't check its refund. You can ask to cancel it later.";
  }
}

export function formatReview(option: RecoveryOption, lang: SupportedLanguage): string {
  const ar = lang === "ar";
  const { missingBags } = option.costBreakdown;
  const isGroup = option.passengerCount > 1;
  const stops = option.stops === 0
    ? ar ? "مباشرة" : "Direct"
    : ar ? `عدد التوقفات: ${option.stops}` : `${option.stops} stop(s)`;
  const bags = option.checkedBagsIncluded;
  const total = formatAmount(getRebookingTotal(option), option.currency);
  const feeLines = [
    ...(option.coveredByCare
      ? [`• ${ar ? "رسوم الخدمة: لا يوجد، ضمن رعاية تغيّر الرحلات" : "Service fee: none, your disruption care covers it"}`]
      : option.serviceFee
        ? [`• ${ar ? "رسوم الخدمة" : "Service fee"}: ${formatAmount(option.serviceFee, option.currency)}`]
        : []),
    `• *${ar ? "السعر الإجمالي" : "Total price"}: ${total}*`,
  ];
  const lines = ar
    ? [
        `*${option.airline} (${option.flightNumber})*`,
        `• المسار: ${option.originIata} - ${option.destinationIata} (${stops})`,
        `• المغادرة: ${option.departure}`,
        `• الوصول: ${option.arrival}`,
        `• التذكرة: ${formatAmount(option.fareTotal, option.currency)}${isGroup ? ` (عدد المسافرين: ${option.passengerCount})` : ""}`,
        ...feeLines,
        `• الشنط المشحونة${isGroup ? " لكل مسافر" : ""}: ${bags}${missingBags > 0 ? ` (أقل من حجزك الأصلي بعدد ${missingBags})` : ""}`,
        `• الشروط: ${describeRules(option, lang)}`,
      ]
    : [
        `*${option.airline} (${option.flightNumber})*`,
        `• Route: ${option.originIata} to ${option.destinationIata} (${stops})`,
        `• Departure: ${option.departure}`,
        `• Arrival: ${option.arrival}`,
        `• Ticket: ${formatAmount(option.fareTotal, option.currency)}${isGroup ? ` for ${option.passengerCount} travelers` : ""}`,
        ...feeLines,
        `• Checked bags${isGroup ? " per traveler" : ""}: ${bags}${missingBags > 0 ? ` (${missingBags} fewer than your original booking)` : ""}`,
        `• Rules: ${describeRules(option, lang)}`,
      ];
  if (option.oldTicketPlan) {
    lines.push(`• ${ar ? "التذكرة القديمة" : "Old ticket"}: ${describeOldTicket(option.oldTicketPlan, lang)}`);
  }
  lines.push(
    "",
    ar
      ? "رد بكلمة *تأكيد* للحجز، أو *إلغاء* للتراجع. لن نحجز أي شيء قبل موافقتك."
      : "Reply *CONFIRM* to book it, or *CANCEL* to stop. Nothing is booked until you confirm."
  );
  return lines.join("\n");
}

function describeChanges(
  before: RecoveryOption,
  after: RecoveryOption,
  lang: SupportedLanguage
): string {
  const ar = lang === "ar";
  const lines = [ar ? "تغير العرض، ولم نحجز أي شيء." : "The offer changed. Nothing was booked."];
  if (before.fareTotal !== after.fareTotal || before.currency !== after.currency) {
    lines.push(
      ar
        ? `• السعر الإجمالي: كان ${formatAmount(getRebookingTotal(before), before.currency)}، والآن *${formatAmount(getRebookingTotal(after), after.currency)}*`
        : `• Total price: was ${formatAmount(getRebookingTotal(before), before.currency)}, now *${formatAmount(getRebookingTotal(after), after.currency)}*`
    );
  }
  const [oldRules, newRules] = [describeRules(before, lang), describeRules(after, lang)];
  if (oldRules !== newRules) {
    lines.push(
      ar
        ? `• الشروط: كانت ${oldRules}، والآن *${newRules}*`
        : `• Rules: was ${oldRules}, now *${newRules}*`
    );
  }
  return lines.join("\n");
}

function askForNumber(count: number, lang: SupportedLanguage): string {
  if (lang === "ar") {
    return count === 1
      ? "رد برقم *1* لعرض التفاصيل قبل التأكيد، أو *إلغاء*."
      : "رد برقم *1* أو *2* لعرض التفاصيل قبل التأكيد، أو *إلغاء*.";
  }
  return count === 1
    ? "Reply *1* to see the details before you confirm, or *CANCEL*."
    : "Reply *1* or *2* to see the details before you confirm, or *CANCEL*.";
}

function formatOptionList(options: RecoveryOption[], lang: SupportedLanguage): string {
  const lines = options.map(
    (o, i) => `*${i + 1}.* ${o.airline}, ${o.departure}, ${formatAmount(getRebookingTotal(o), o.currency)} (${describeRebookingFee(o, lang)})`
  );
  const heading = lang === "ar" ? "الرحلات البديلة:" : "Your replacement flights:";
  return [heading, ...lines, askForNumber(options.length, lang)].join("\n");
}

function formatMissingDetails(missing: string[], lang: SupportedLanguage): string {
  const names = lang === "ar" ? PASSENGER_FIELDS_AR : PASSENGER_FIELDS_EN;
  const list = missing
    .map((entry) => {
      const [, passenger, field] = entry.match(/^Passenger (\d+): (.+)$/) ?? [];
      if (!field) return entry;
      return `• ${lang === "ar" ? "المسافر" : "Traveler"} ${passenger}: ${names[field] ?? field}`;
    })
    .join("\n");
  return lang === "ar"
    ? `لم نحجز أي شيء لأن هذه البيانات ناقصة:\n${list}\nلا يمكننا إكمال هذا الحجز من المحادثة. تواصل مع شركة الطيران لإعادة الحجز، أو راسلنا على ${SUPPORT_EMAIL}.`
    : `Nothing was booked, because these details are missing:\n${list}\nWe can't finish this booking in the chat. Please contact the airline to rebook, or email us at ${SUPPORT_EMAIL}.`;
}

function formatSuccess(
  result: ConfirmRebookingResult,
  agreed: RecoveryOption,
  oldPnr: string | null,
  hadSeats: boolean,
  lang: SupportedLanguage
): string {
  const ar = lang === "ar";
  const plan = agreed.oldTicketPlan;
  const agreedTotal = getRebookingTotal(agreed);
  const wasMore = agreedTotal > (result.totalPaid ?? agreedTotal);
  const before = formatAmount(agreedTotal, agreed.currency);
  const lines = ar
    ? [
        "تم تأكيد حجزك البديل:",
        `• رقم الحجز الجديد (PNR): *${result.newPnr}*`,
        `• الرحلة: ${result.airline} (${result.flightNumber})`,
        `• عدد المسافرين: ${result.passengerCount}`,
        `• الإجمالي المدفوع: ${formatAmount(result.totalPaid ?? 0, result.currency ?? "")}${wasMore ? ` (كان ${before})` : ""}`,
      ]
    : [
        "Your replacement flight is booked:",
        `• New booking number (PNR): *${result.newPnr}*`,
        `• Flight: ${result.airline} (${result.flightNumber})`,
        `• Travelers: ${result.passengerCount}`,
        `• Total paid: ${formatAmount(result.totalPaid ?? 0, result.currency ?? "")}${wasMore ? ` (was ${before})` : ""}`,
      ];
  if (hadSeats) {
    lines.push(
      ar
        ? "• المقعد الذي اخترته كان للرحلة القديمة فقط. اطلب مقعداً جديداً عند تسجيل الوصول."
        : "• The seat you chose was only for the old flight. Ask for a new one at check-in."
    );
  }
  const old = result.oldTicketCancellation;
  if (old?.status === "cancelled") {
    lines.push(
      ar
        ? `• تم إلغاء التذكرة القديمة. المبلغ المسترد: ${old.refundAmount} ${old.refundCurrency}`
        : `• Old ticket cancelled. Refund: ${old.refundAmount} ${old.refundCurrency}`
    );
  } else if (plan?.kind === "refund") {
    const pnr = oldPnr ? ` ${oldPnr}` : "";
    lines.push(
      ar
        ? `• لم نتمكن من تأكيد إلغاء التذكرة القديمة بالمبلغ الذي وافقت عليه. للمحاولة مرة أخرى اكتب: الغي الحجز${pnr}`
        : `• We couldn't confirm that your old ticket was cancelled for the refund you agreed to. To try again, reply: cancel my booking${pnr}`
    );
  }
  return lines.join("\n");
}

const FAILURES: Partial<
  Record<ConfirmRebookingResult["code"], { stillOpen: boolean; en: string; ar: string }>
> = {
  DUFFEL_ORDER_FAILED: {
    stillOpen: true,
    en: "The airline did not accept this booking, so nothing was booked. You can try again or pick the other option.",
    ar: "شركة الطيران لم تقبل هذا الحجز، ولم نحجز أي شيء. يمكنك المحاولة مرة أخرى أو اختيار الخيار الثاني.",
  },
  BOOKING_CHECK_FAILED: {
    stillOpen: true,
    en: "We couldn't check your booking just now, so nothing was booked. Please try again in a minute.",
    ar: "لم نتمكن من التحقق من حجزك الآن، ولم نحجز أي شيء. حاول مرة أخرى بعد دقيقة.",
  },
  ORDER_STATUS_UNKNOWN: {
    stillOpen: false,
    en: `We could not confirm whether your new ticket was issued. Please don't book again yet. Email ${SUPPORT_EMAIL} and we'll check it with the airline.`,
    ar: `لم نتمكن من التأكد من صدور تذكرتك الجديدة. رجاءً لا تحجز مرة أخرى الآن. راسلنا على ${SUPPORT_EMAIL} لنتأكد مع شركة الطيران.`,
  },
  ALREADY_REBOOKED: {
    stillOpen: false,
    en: "This trip is already rebooked, being rebooked, or cancelled, so nothing more was booked. Reply *my bookings* to see it.",
    ar: "هذه الرحلة تم تغيير حجزها أو إلغاؤها أو جاري العمل عليها، ولم نحجز شيئاً إضافياً. اكتب *حجوزاتي* لعرضها.",
  },
};
const NO_FLIGHT_LEFT = {
  stillOpen: false,
  en: "That flight is no longer available and nothing was booked. Tell me your route and date and I'll search for other flights.",
  ar: "هذه الرحلة لم تعد متوفرة ولم نحجز أي شيء. أخبرني بالمسار والتاريخ لأبحث لك عن رحلات أخرى.",
};

/**
 * An alert can arrive while Agent 1 or 2 is still answering. Their saved session then hides
 * it, and a "1" would reach the wrong agent. Gives the next reply back to Agent 3, or returns
 * a reminder when the traveler has a flight list, because "1" belongs to that list.
 */
export async function resumeNewAlert(
  session: AgentSessionState,
  sinceMs: number
): Promise<string> {
  try {
    if (!(await hasNewPendingDisruption(session.phoneNumber, sinceMs))) return "";
    if (session.lastRankedFlights.length > 0) {
      return session.language === "ar"
        ? "عندك أيضاً رحلات بديلة بانتظارك. اكتب *البدائل* لعرضها."
        : "You also have replacement flights waiting. Reply *replacements* to see them.";
    }
    await setActiveAgent(session.phoneNumber, "disruption_agent");
    session.activeAgent = "disruption_agent";
  } catch (err) {
    // The traveler's answer matters more than this check
    console.warn(`[Agent3] New alert check failed: ${err instanceof Error ? err.message : err}`);
  }
  return "";
}

/**
 * Handles replies to a disruption alert. A number only shows the full details; the booking
 * needs a separate confirmation. Anything else goes to Agent 1 or 2, so the chat stays free.
 */
export async function handleDisruptionReply(
  session: AgentSessionState,
  userMessage: string
): Promise<DisruptionChatResult> {
  const { phoneNumber } = session;
  const isActive = session.activeAgent === "disruption_agent";
  const text = normalizeReply(userMessage);
  if (!isActive && !SHOW_OPTIONS_PATTERN.test(text)) {
    return { handled: false, reply: "", nextAgent: session.activeAgent };
  }

  const eventId = await getPendingDisruptionId(phoneNumber);
  const record = eventId ? await fetchDisruptionEventById(eventId) : null;
  const previousAgent = isActive
    ? await getAgentBeforeAlert(phoneNumber, session.activeCheckoutSessionId)
    : session.activeAgent;
  if (!eventId || record?.recoveryStatus !== "options_presented" || record.options.length === 0) {
    return { handled: false, reply: "", nextAgent: previousAgent };
  }

  const { options } = record;
  const lang = getReplyLanguage(userMessage, record.aiAlert);
  const stay = (reply: string): DisruptionChatResult => ({
    handled: true,
    reply,
    nextAgent: "disruption_agent",
  });
  const finish = (reply: string): DisruptionChatResult => ({
    handled: true,
    reply,
    nextAgent: previousAgent,
  });

  const picked = pickOption(options, text);
  if (picked) {
    const reviewed = {
      ...picked,
      oldTicketPlan: await quoteOldTicketRefund(record.context, phoneNumber),
    };
    await saveUpdatedOptions(
      record,
      options.map((o) => (o === picked ? reviewed : { ...o, oldTicketPlan: undefined }))
    );
    return stay(formatReview(reviewed, lang));
  }

  const staged = options.find((o) => o.oldTicketPlan);
  if (isActive && CONFIRM_PATTERN.test(text)) {
    return staged
      ? confirmStagedOption(session, record, staged, lang, stay, finish)
      : stay(askForNumber(options.length, lang));
  }

  if (isActive && DISMISS_PATTERN.test(text)) {
    return finish(
      lang === "ar"
        ? "لم نحجز أي بديل ولم يتغير حجزك الحالي. لعرض الخيارات مرة أخرى اكتب *البدائل*."
        : "No problem. Nothing was booked and your current booking is unchanged. To see the options again, reply *replacements*."
    );
  }

  if (SHOW_OPTIONS_PATTERN.test(text)) {
    // A new list needs a new choice, so an earlier review can no longer be confirmed
    if (staged) {
      await saveUpdatedOptions(record, options.map((o) => ({ ...o, oldTicketPlan: undefined })));
    }
    return stay(formatOptionList(options, lang));
  }

  return {
    handled: false,
    reply:
      lang === "ar"
        ? `رحلاتك البديلة عن ${record.context.flightNumber} ما زالت بانتظارك. اكتب *البدائل* لعرضها.`
        : `Your replacement flights for ${record.context.flightNumber} are still waiting. Reply *replacements* to see them.`,
    nextAgent: previousAgent,
  };
}

async function confirmStagedOption(
  session: AgentSessionState,
  record: StoredDisruptionRecord,
  staged: RecoveryOption,
  lang: SupportedLanguage,
  stay: (reply: string) => DisruptionChatResult,
  finish: (reply: string) => DisruptionChatResult
): Promise<DisruptionChatResult> {
  const plan = staged.oldTicketPlan;
  const result = await confirmDisruptionRebooking({
    disruptionEventId: record.context.disruptionEventId,
    offerId: staged.offerId,
    fallbackPassenger: session.savedProfile,
    agreedRefund: plan?.kind === "refund" ? { amount: plan.amount, currency: plan.currency } : null,
  });

  if (result.success) {
    const { orderId, originalPnr } = record.context;
    const [oldOrder] = await Promise.all([
      orderId ? getBookedOrderById(orderId).catch(() => null) : null,
      clearPendingDisruption(session.phoneNumber).catch(() => undefined),
    ]);
    const hadSeats = Boolean(oldOrder?.flight.seats?.length);
    return finish(formatSuccess(result, staged, originalPnr, hadSeats, lang));
  }

  if (result.code === "CONFIRMATION_REQUIRED") {
    const updated = result.updatedOptions ?? [];
    const sameFlight = updated.find(
      (o) => o.flightNumber === staged.flightNumber && o.departureIso === staged.departureIso
    );
    if (sameFlight?.oldTicketPlan) {
      return stay(`${describeChanges(staged, sameFlight, lang)}\n\n${formatReview(sameFlight, lang)}`);
    }
    const gone =
      lang === "ar"
        ? `رحلة ${staged.flightNumber} لم تعد متوفرة، ولم نحجز أي شيء.`
        : `${staged.flightNumber} is no longer available. Nothing was booked.`;
    return stay(`${gone}\n${formatOptionList(updated, lang)}`);
  }

  if (result.code === "PASSENGER_DETAILS_REQUIRED") {
    return finish(formatMissingDetails(result.missingPassengerFields ?? [], lang));
  }

  const failure = FAILURES[result.code] ?? NO_FLIGHT_LEFT;
  return failure.stillOpen ? stay(failure[lang]) : finish(failure[lang]);
}
