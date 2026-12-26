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

export interface TravelerDetailsCheck {
  accepted: TravelerDetails;
  invalid: TravelerDetailField[];
  notSaid: TravelerDetailField[];
  alreadySaved: TravelerDetailField[];
}

/**
 * Accepts only valid details the traveler really wrote. Saved details are never replaced, so
 * booking for a friend cannot overwrite the traveler's own profile.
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
    alreadySaved: [],
  };

  for (const field of DETAIL_FIELDS) {
    const value = details[field]?.trim();
    if (!value) continue;
    const saved = profile?.[field]?.trim();
    if (saved) {
      if (saved.toLowerCase() !== value.toLowerCase()) result.alreadySaved.push(field);
    } else if (!isValid(field, value, nowMs)) {
      result.invalid.push(field);
    } else if (!wasSaid(field, value, said)) {
      result.notSaid.push(field);
    } else {
      result.accepted[field] = value;
    }
  }
  return result;
}
