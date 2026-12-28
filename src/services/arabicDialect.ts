// src/services/arabicDialect.ts
import type { SavedProfile, SupportedLanguage } from "../types.js";

export type ArabicDialect = "gulf" | "egyptian";
/** The wording of a reply: English, simple neutral Arabic, or one Arabic dialect. */
export type ReplyVoice = SupportedLanguage | ArabicDialect;

// Words are stored normalized (see normalizeArabic). Only words that clearly belong to one dialect.
const DIALECT_WORDS: Record<ArabicDialect, Set<string>> = {
  gulf: new Set([
    "ابي", "ابغي", "ابغا", "نبي", "نبغي", "ودي", "باكر", "عقب", "وش", "ايش",
    "شنو", "شلون", "الحين", "وين", "تكفي", "ابيها", "ابا", "باجر", "جنطه", "جنط",
  ]),
  egyptian: new Set([
    "عايز", "عايزه", "عايزين", "عاوز", "عاوزه", "عاوزين", "النهارده", "دلوقتي",
    "ازاي", "ايه", "امتي", "فين", "كده", "مش", "معايا", "شوفلي", "احجزلي",
  ]),
};

const GULF_NATIONALITIES = new Set(["AE", "SA", "QA", "KW", "BH", "OM"]);

export function normalizeArabic(text: string): string {
  return text
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");
}

export function detectDialect(message: string): ArabicDialect | null {
  const words = normalizeArabic(message).split(/[^\u0621-\u064A]+/).filter(Boolean);
  // At the start, "ايه" can be the Gulf "yes" as well as the Egyptian "what"
  if (words[0] === "ايه") words.shift();
  const gulf = words.filter((w) => DIALECT_WORDS.gulf.has(w)).length;
  const egyptian = words.filter((w) => DIALECT_WORDS.egyptian.has(w)).length;
  if (gulf === egyptian) return null;
  return gulf > egyptian ? "gulf" : "egyptian";
}

/**
 * Picks the reply dialect from the traveler's own words, newest message first, so a neutral
 * follow-up keeps the dialect of the conversation. Falls back to nationality, then null.
 */
export function resolveArabicDialect(
  userMessagesNewestFirst: string[],
  profile: SavedProfile | null
): ArabicDialect | null {
  for (const message of userMessagesNewestFirst) {
    const dialect = detectDialect(message);
    if (dialect) return dialect;
  }
  const nationality = profile?.nationality?.toUpperCase();
  if (nationality === "EG") return "egyptian";
  if (nationality && GULF_NATIONALITIES.has(nationality)) return "gulf";
  return null;
}

/**
 * The voice for messages written in code, so they match the traveler's own dialect.
 */
export function resolveReplyVoice(
  session: { language: SupportedLanguage; savedProfile: SavedProfile | null; userMessages?: string[] },
  userMessagesNewestFirst: string[] = session.userMessages ?? []
): ReplyVoice {
  if (session.language === "en") return "en";
  return resolveArabicDialect(userMessagesNewestFirst, session.savedProfile) ?? "ar";
}
