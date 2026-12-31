// src/services/support.ts
// How a traveler reaches a person. Nobody reads the chats, so replies must never say otherwise.
import type { ReplyVoice } from "./arabicDialect.js";

export const SUPPORT_EMAIL = "ahmmed.dev@gmail.com";

/** For the agents' prompts, when a request for help is worded in a way the code does not catch. */
export const SUPPORT_FACTS = `If the traveler wants a person, has a complaint, or has a problem with a booking that you can't solve, tell them to email ${SUPPORT_EMAIL} with their booking number if they have one. You can't pass messages to the team, so never say you did, and never promise when they will reply.`;

const REPLY: Record<ReplyVoice, string> = {
  en: `I'm an AI assistant. To reach a person, email ${SUPPORT_EMAIL} and add your booking number if you have one. I can still help you here with flights and your booking.`,
  ar: `أنا مساعد ذكي ولست شخصاً. للتواصل مع شخص من فريقنا، راسلنا على ${SUPPORT_EMAIL} واكتب رقم حجزك إن وجد. ويمكنني مساعدتك هنا في الرحلات وحجزك.`,
  gulf: `أنا مساعد ذكي مو شخص. إذا تبي تتواصل مع شخص من فريقنا، راسلنا على ${SUPPORT_EMAIL} واكتب رقم حجزك إذا عندك. وأقدر أساعدك هني في الرحلات وحجزك.`,
  egyptian: `أنا مساعد ذكي مش شخص. لو عايز تتواصل مع حد من فريقنا، ابعت لنا على ${SUPPORT_EMAIL} واكتب رقم حجزك لو عندك. وأقدر أساعدك هنا في الرحلات وحجزك.`,
};

export function getSupportReply(voice: ReplyVoice): string {
  return REPLY[voice];
}

const PERSON =
  "(human|humans|person|someone|somebody|agent|representative|operator|manager|staff|customer (service|support|care)|support|(your|the) team)";
const ENGLISH = new RegExp(
  [
    `\\b(talk|speak|chat) (to|with) (an? |the |your )?((real|live|actual|human) )*${PERSON}\\b`,
    `\\b(connect|transfer) me (to|with) (an? |the |your )?((real|live|actual|human) )*${PERSON}\\b`,
    "\\b(real|actual|live) (human|person|agent)\\b",
    "\\bhuman (agent|support|help|being)\\b",
    "\\bcustomer (service|support|care)\\b",
    "\\b(contact|reach|email|call) (you|your (team|support)|support)\\b",
    "\\bsupport (email|number|team|phone)\\b",
  ].join("|"),
  "i"
);

// Arabic letters are not \w, so words are bounded by hand. "أحد" must not match "الأحد" (Sunday).
const ARABIC =
  /(?<![\u0600-\u06FF])((([اأ]?ت?كلم|[اأ]تحدث|التحدث|التكلم|[اأ]?تواصل|التواصل|[اأ]حاكي|[اأ]رمس|حولني)\s+(\S+\s+)?(شخص|موظف|[اإ]نسان|حد|[اأ]حد|ممثل|مسؤول|الدعم|فريقكم|الفريق|خدم[ةه] العملاء))|خدم[ةه] العملاء|(موظف|شخص|[اإ]نسان) حقيقي|الدعم الفني|([اإ]يميل|رقم|بريد) الدعم)(?![\u0600-\u06FF])/;

/** Longer messages usually carry trip details too, so those go to the agents. */
const MAX_REQUEST_LENGTH = 120;

export function asksForPerson(message: string): boolean {
  const text = message.trim();
  return text.length <= MAX_REQUEST_LENGTH && (ENGLISH.test(text) || ARABIC.test(text));
}
