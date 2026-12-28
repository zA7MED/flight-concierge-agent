// src/services/travelerDetails.ts
import { toPlainNumbers } from "./replyCheck.js";
import type { SavedProfile } from "../types.js";

const DETAIL_FIELDS = [
  "title",
  "givenName",
  "familyName",
  "dateOfBirth",
  "email",
  "passportNumber",
  "passportExpiry",
  "nationality",
] as const;

export type TravelerDetailField = (typeof DETAIL_FIELDS)[number];
export type TravelerDetails = Partial<Record<TravelerDetailField, string | null>>;

const REQUIRED_FIELDS: TravelerDetailField[] = [
  "title",
  "givenName",
  "familyName",
  "dateOfBirth",
  "email",
];
const PASSPORT_FIELDS: TravelerDetailField[] = [
  "passportNumber",
  "passportExpiry",
  "nationality",
];
const ADULT_AGE = 18;

/**
 * Lists the details Duffel needs to issue a ticket that we do not have yet.
 */
export function getMissingPassengerFields(
  profile: SavedProfile | null,
  passportRequired: boolean = false
): string[] {
  const needed = passportRequired
    ? [...REQUIRED_FIELDS, ...PASSPORT_FIELDS]
    : REQUIRED_FIELDS;
  return needed.filter((field) => !profile?.[field]?.trim());
}

function isRealDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isValid(field: TravelerDetailField, value: string, nowMs: number): boolean {
  switch (field) {
    case "title":
      return ["mr", "ms", "mrs"].includes(value);
    case "givenName":
    case "familyName":
      return /^\p{Script=Latin}[\p{Script=Latin}\p{M}\s'-]*$/u.test(value);
    case "dateOfBirth": {
      if (!isRealDate(value)) return false;
      const adultSince = new Date(`${value}T00:00:00Z`);
      adultSince.setUTCFullYear(adultSince.getUTCFullYear() + ADULT_AGE);
      return adultSince.getTime() <= nowMs && value > "1900";
    }
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case "passportNumber":
      return /^[A-Z0-9]{5,15}$/i.test(value);
    case "passportExpiry":
      return isRealDate(value) && Date.parse(value) > nowMs;
    case "nationality":
      return /^[A-Z]{2}$/.test(value);
  }
}

/**
 * Checks a detail against the traveler's own messages. Titles and nationalities are
 * reworded by the model ("Egyptian" to "EG"), so the traveler checks those when they are
 * repeated back.
 */
function wasSaid(field: TravelerDetailField, value: string, said: string): boolean {
  if (field === "title" || field === "nationality") return true;
  if (field === "dateOfBirth" || field === "passportExpiry") {
    const numbers = (said.match(/\d+/g) ?? []).map(Number);
    const [year, , day] = value.split("-").map(Number);
    return numbers.includes(day) && (numbers.includes(year) || numbers.includes(year % 100));
  }
  const words = value.toLowerCase().split(/\s+/);
  return words.every((word) => said.includes(word));
}

const TITLE_WORDS =
  /\b(mr|mrs|ms|miss|male|female|man|woman)\b|سيدة|سيده|آنسة|انسة|مدام|ذكر|أنثى|انثى|رجل|امرأة|بنت|ولد/i;
const NATIONALITY_WORDS = /\b(nationality|citizen|i'?m|i am)\b|جنسي|(^|\s)(أنا|انا)(\s|$)/i;
const OWN_NAME_WORDS = /\bmy (?:(?:full|first|given|last|family|real) )?name\b|(^|\s)(اسمي|إسمي)(\s|$)/i;
const OTHER_PERSON_WORDS =
  /\bmy (wife|husband|sister|brother|mother|father|mom|dad|son|daughter|friend|cousin|colleague)\b|زوجتي|زوجي|مراتي|جوزي|أختي|اختي|أخوي|اخوي|أخويا|اخويا|أمي|والدتي|والدي|ابني|بنتي|صديقي|صديقتي|صاحبي/i;

function countEdits(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

function isSimilarName(a: string, b: string): boolean {
  return countEdits(a, b) <= Math.ceil(Math.max(a.length, b.length) / 3);
}

/**
 * True if the details belong to someone else, e.g. "book for Sara". Fixing a typo, swapping
 * the first and family name, or writing "my name is ..." is still the same traveler.
 */
function isOtherTraveler(
  details: TravelerDetails,
  profile: SavedProfile,
  newestMessage: string
): boolean {
  const isChanged = (field: TravelerDetailField) => {
    const value = details[field]?.trim().toLowerCase();
    return Boolean(value) && value !== profile[field]?.trim().toLowerCase();
  };
  if (OTHER_PERSON_WORDS.test(newestMessage)) return DETAIL_FIELDS.some(isChanged);
  if (!isChanged("givenName") || OWN_NAME_WORDS.test(newestMessage)) return false;
  const savedNames = `${profile.givenName} ${profile.familyName}`.toLowerCase().split(/\s+/);
  const newNames = details.givenName!.trim().toLowerCase().split(/\s+/);
  return !newNames.some((name) => savedNames.some((saved) => isSimilarName(name, saved)));
}

/** True if the traveler wrote this new value for a saved detail in their latest messages. */
function wasCorrected(
  field: TravelerDetailField,
  value: string,
  saved: string,
  latestMessages: string[]
): boolean {
  if (field === "title") return TITLE_WORDS.test(latestMessages[0] ?? "");
  const said = toPlainNumbers(latestMessages.join("\n")).toLowerCase();
  if (field === "nationality") return NATIONALITY_WORDS.test(said);
  if (field === "dateOfBirth" || field === "passportExpiry") {
    // "It is the 4th, not the 3rd" names only the part that was wrong
    const numbers = (said.match(/\d+/g) ?? []).map(Number);
    const [year, , day] = value.split("-").map(Number);
    const [savedYear, , savedDay] = saved.split("-").map(Number);
    return (
      (day === savedDay || numbers.includes(day)) &&
      (year === savedYear || numbers.includes(year) || numbers.includes(year % 100))
    );
  }
  return wasSaid(field, value, said);
}

/**
 * True if a reply states an email or birth date other than the saved one, so the traveler
 * would believe a correction was saved when it was not.
 */
export function contradictsProfile(reply: string, profile: SavedProfile): boolean {
  const text = toPlainNumbers(reply);
  const emails = text.match(/[^\s@*_<>()،,:]+@[^\s@*_<>()،,]+\.[a-z]{2,}/gi) ?? [];
  if (emails.some((email) => email.toLowerCase() !== profile.email.toLowerCase())) return true;

  const [year, , day] = profile.dateOfBirth.split("-").map(Number);
  return text.split("\n").some((line) => {
    if (!/birth|\bborn\b|ميلاد|مواليد/i.test(line)) return false;
    const numbers = (line.match(/\d+/g) ?? []).map(Number);
    return numbers.some((n) => n > 1900) && !(numbers.includes(year) && numbers.includes(day));
  });
}

// "Yes, change it" often follows the message with the new value
const CORRECTION_WINDOW = 2;

export interface TravelerDetailsCheck {
  accepted: TravelerDetails;
  invalid: TravelerDetailField[];
  notSaid: TravelerDetailField[];
  /** Differs from the saved value, but the traveler did not just write it, so it is ignored. */
  notCorrected: TravelerDetailField[];
  /** The details are for someone else. Nothing is accepted, to protect the saved profile. */
  otherTraveler: boolean;
}

/**
 * Accepts only valid details the traveler really wrote. A saved detail changes only when the
 * traveler has just written its new value, and never to someone else's details.
 */
export function checkTravelerDetails(
  details: TravelerDetails,
  profile: SavedProfile | null,
  userMessages: string[],
  nowMs: number
): TravelerDetailsCheck {
  const said = toPlainNumbers(userMessages.join("\n")).toLowerCase();
  const result: TravelerDetailsCheck = {
    accepted: {},
    invalid: [],
    notSaid: [],
    notCorrected: [],
    otherTraveler: false,
  };
  if (profile && isOtherTraveler(details, profile, userMessages[0] ?? "")) {
    result.otherTraveler = true;
    return result;
  }

  const latestMessages = userMessages.slice(0, CORRECTION_WINDOW);
  for (const field of DETAIL_FIELDS) {
    const value = details[field]?.trim();
    if (!value) continue;
    const saved = profile?.[field]?.trim();
    if (saved?.toLowerCase() === value.toLowerCase()) continue;
    if (saved && !wasCorrected(field, value, saved, latestMessages)) {
      result.notCorrected.push(field);
    } else if (!isValid(field, value, nowMs)) {
      result.invalid.push(field);
    } else if (!saved && !wasSaid(field, value, said)) {
      result.notSaid.push(field);
    } else {
      result.accepted[field] = value;
    }
  }
  // The title is worked out from the first name, so it may change with it
  if (result.accepted.givenName && result.notCorrected.includes("title") && details.title) {
    result.accepted.title = details.title;
    result.notCorrected = result.notCorrected.filter((field) => field !== "title");
  }
  return result;
}
