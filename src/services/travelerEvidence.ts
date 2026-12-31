// src/services/travelerEvidence.ts
import { normalizeArabic } from "./arabicDialect.js";
import type { TripDetail } from "./chatMessages.js";
import type { SearchCriteria } from "../types.js";

/**
 * The traveler's exact words behind each search detail, as quoted by the model.
 */
export interface TravelerWords {
  origin: string | null;
  destination: string | null;
  departureDate: string | null;
  returnTrip: string | null;
  returnDate: string | null;
  checkedBags: string | null;
  preferredTime: string | null;
}

function normalize(text: string): string {
  return normalizeArabic(text).toLowerCase().replace(/\s+/g, " ").trim();
}

// Words of a booking request that say nothing about the trip. The model sometimes quotes one
// of these ("ابي") as the departure city when none was given.
const REQUEST_WORDS = new Set(
  normalize(
    "ابي ابغى ابغي ابا ودي بدي عايز عايزه عاوز عاوزه محتاج محتاجه اريد احجز احجزلي حجز شوفلي دورلي لي طالع مسافر اسافر اروح رحلة رحله رحلات طيارة طيران تذكرة سفر من الى إلى على في يوم مع لو سمحت مرحبا السلام عليكم هلا اهلا " +
      "i i'm im we want need would like to from a an the my me please book booking find get go going fly flying travel flight flights ticket trip hi hello hey on in with for"
  ).split(" ")
);

/** The words of a quote that could name a trip detail. */
function meaningfulWords(quote: string | null): string[] {
  return normalize(quote ?? "")
    .split(/[\s,،.!?؟]+/)
    .filter((word) => word !== "" && !REQUEST_WORDS.has(word));
}

function isQuoted(quote: string | null, userMessages: string[]): boolean {
  const wanted = normalize(quote ?? "");
  return (
    meaningfulWords(quote).length > 0 &&
    userMessages.some((message) => normalize(message).includes(wanted))
  );
}

// "Somewhere warm" and "next week" are wishes. The model would pick a city or day by itself.
const VAGUE_PLACE_WORDS = new Set(
  normalize(
    "somewhere anywhere someplace place places city country destination warm warmer hot sunny cold cool nice cheap cheaper beach any good fun new " +
      "اي مكان بلد مدينة وجهة دافي دافئ حار بارد حلو رخيص ارخص بحر شاطئ"
  ).split(" ")
);
const VAGUE_DATE_WORDS = new Set(
  normalize(
    "next this coming week weekend month soon sometime later early late end middle of " +
      "الاسبوع اسبوع الشهر شهر الجاي القادم الجاية اللي جاي قريب قريبا بعدين اخر اول نص"
  ).split(" ")
);

/** True if the traveler named a place or day, not only a wish such as "somewhere warm". */
function namesDetail(quote: string | null, vagueWords: Set<string>, userMessages: string[]): boolean {
  return (
    isQuoted(quote, userMessages) && meaningfulWords(quote).some((word) => !vagueWords.has(word))
  );
}

// Both checked on normalized text (see normalize)
const PEOPLE_AR = "(زوجتي|زوجي|مراتي|جوزي|ابني|بنتي|اولادي|ولادي|عيالي|اطفالي|عايلتي|عائلتي|عيلتي|اهلي|امي|ابوي|والدتي|والدي|اختي|اخوي|اخويا|صديقي|صديقتي|صاحبي|صاحبتي)";
const GROUP_WORDS = new RegExp(
  [
    "\\b([2-9]|two|three|four|five|six) (adults?|people|persons?|passengers?|travell?ers?|seats|tickets|of us)\\b",
    "\\b(child|children|kids?|infants?|baby|babies|toddlers?|family of|group of|both of us|all of us)\\b",
    "\\b(me and|with|for|and) my (wife|husband|partner|family|parents|mother|father|mom|dad|sister|brother|son|daughter|friends?|colleagues?)\\b",
    "(^|[^ء-ي])و?(ال|لل|ل|ب)?(شخصين|بالغين|مسافرين|تذكرتين|نفرين|طفل|طفلين|اطفال|رضيع)(?![ء-ي])",
    "([2-9٢-٩]|ثلاثه|ثلاث|تلاته|تلات|اربعه|اربع|خمسه|خمس) (اشخاص|بالغين|مسافرين|تذاكر|افراد|انفار)",
    `(^|[^ء-ي])(مع |ول?|ل)${PEOPLE_AR}(?![ء-ي])`,
  ].join("|")
);
const SEAT_WORDS = new RegExp(
  [
    "\\b(window|aisle|middle|exit row|front|extra legroom) seats?\\b|\\b(near|by|next to) the (window|aisle)\\b|\\blegroom\\b",
    "\\b(choose|pick|select|change|reserve) (a |an |my |the |our )?seats?\\b|\\bseat (selection|map|number)\\b|\\b(what|which) seat\\b",
    "(اختار|اختيار|احدد|تحديد|احجز) ?(ال)?(مقعد|كرسي|مكان)|(مقعد|كرسي) .{0,8}(شباك|نافذه|ممر|طيقه)|(جنب|عند|علي) (ال)?(شباك|نافذه|ممر|طيقه)",
  ].join("|")
);
const RECENT_MESSAGES = 4;

/**
 * True if the traveler asked for more than one adult or for a child. Read from their words by
 * code, because the model sometimes reports a group nobody mentioned.
 */
export function asksForGroup(userMessagesNewestFirst: string[]): boolean {
  return userMessagesNewestFirst
    .slice(0, RECENT_MESSAGES)
    .some((message) => GROUP_WORDS.test(normalize(message)));
}

/** True if the traveler asked about choosing a seat in their last few messages. */
export function asksForSeat(userMessagesNewestFirst: string[], recent = RECENT_MESSAGES): boolean {
  return userMessagesNewestFirst
    .slice(0, recent)
    .some((message) => SEAT_WORDS.test(normalize(message)));
}

// Words that ask to come back, or a stay or date range that implies it
const RETURN_REQUEST =
  /\b(return|returning|back|round ?-?trip|two way|until|till|for (a|an|one|two|three|\p{Nd}+) (days?|nights?|weeks?|months?))\b|\p{Nd} ?(to|-|–|until|till|الي|لين|لحد|ل) ?\p{Nd}|عوده|رجوع|رجعه|ارجع|نرجع|راجع|اياب|رايح جاي|رايح راد|روحه ورده|لمده|لغايه|اسبوع|ايام|ليالي/u;

/** True if the traveler asked for a return flight in the words the model quoted. */
function saidReturnTrip(quote: string | null, userMessages: string[]): boolean {
  return isQuoted(quote, userMessages) && RETURN_REQUEST.test(normalize(quote ?? ""));
}

const TIME_WORDS =
  /\b(morning|noon|afternoon|evening|night|early|late|time|any|am|pm)\b|\p{Nd}:\p{Nd}|صبح|صباح|فجر|بدري|ضهر|ظهر|عصر|مغرب|مسا|ليل|وقت|يفرق|فارق/u;

/** True if the traveler gave a time. The model may quote the whole request when they did not. */
function saidTime(words: TravelerWords, userMessages: string[]): boolean {
  const quoted = normalize(words.preferredTime ?? "");
  const isWholeRequest = quoted.includes(normalize(words.destination ?? "") || quoted);
  return isQuoted(quoted, userMessages) && (!isWholeRequest || TIME_WORDS.test(quoted));
}

// Asking to come back is not the same as saying when
const RETURN_WORDS = new Set(
  normalize(
    "return returning back come round trip roundtrip two way date and then ذهاب وعودة عودة العودة إياب واياب رايح جاي راد روحة وردة رجعة الرجعة ارجع وارجع راجع تاريخ و"
  ).split(" ")
);

/** True if the traveler said when they come back, e.g. "Sunday", "1 February" or "for a week". */
function saidReturnDate(words: TravelerWords, userMessages: string[]): boolean {
  const { returnDate, departureDate } = words;
  // One quote may hold both dates ("25 to 30 January"), but not the departure date alone
  const isDepartureOnly =
    normalize(returnDate ?? "") === normalize(departureDate ?? "") &&
    (returnDate?.match(/\p{Nd}+/gu)?.length ?? 0) < 2;
  return (
    isQuoted(returnDate, userMessages) &&
    !isDepartureOnly &&
    meaningfulWords(returnDate).some((word) => !RETURN_WORDS.has(word))
  );
}

/** True if both quotes name the same place, e.g. "دبي" or "ابي رحلة لدبي" and "لدبي". */
function isSamePlace(origin: string | null, destination: string | null): boolean {
  const from = meaningfulWords(origin).join(" ");
  const to = meaningfulWords(destination).join(" ");
  return from === to || `ل${from}` === to || from.replace(/^ال/, "لل") === to;
}

/**
 * Lists the trip details to ask for before the first search. Bags and time have defaults, so
 * they are asked for only once.
 */
export function findMissingTripDetails(
  words: TravelerWords,
  returnDateMissing: boolean,
  userMessages: string[],
  alreadyAsked: readonly TripDetail[]
): TripDetail[] {
  // Trips are one-way unless the traveler's own words ask for a return
  const { returnTrip, returnDate: _returnDate, ...otherWords } = words;
  const askedForReturn =
    saidReturnTrip(returnTrip, userMessages) &&
    !Object.values(otherWords).some((quote) => normalize(quote ?? "") === normalize(returnTrip ?? ""));
  const missing: TripDetail[] = [];
  if (
    !isQuoted(words.origin, userMessages) ||
    isSamePlace(words.origin, words.destination)
  ) {
    missing.push("origin");
  }
  if (!namesDetail(words.destination, VAGUE_PLACE_WORDS, userMessages)) missing.push("destination");
  if (!namesDetail(words.departureDate, VAGUE_DATE_WORDS, userMessages)) missing.push("departureDate");
  else if (returnDateMissing && askedForReturn) missing.push("returnDate");
  for (const detail of ["checkedBags", "preferredTime"] as const) {
    const wasGiven =
      detail === "preferredTime"
        ? saidTime(words, userMessages)
        : isQuoted(words[detail], userMessages);
    if (!wasGiven && !alreadyAsked.includes(detail)) {
      missing.push(detail);
    }
  }
  return missing;
}

/**
 * Lists the details the traveler never gave, so the model cannot search on a guess. A quote
 * counts only if it appears in the traveler's messages. Follow-ups on the previous route
 * ("make it Friday") may reuse that search's details.
 */
export function findUnsupportedDetails(
  criteria: SearchCriteria,
  words: TravelerWords,
  userMessages: string[],
  previous: SearchCriteria | null,
  alreadyAsked: readonly TripDetail[] = []
): Array<keyof TravelerWords> {
  const wasSaid = (quote: string | null) => isQuoted(quote, userMessages);
  const sameRoute =
    previous?.originIata === criteria.originIata &&
    previous?.destinationIata === criteria.destinationIata;

  const unsupported: Array<keyof TravelerWords> = [];
  if (!sameRoute) {
    if (!wasSaid(words.origin) || isSamePlace(words.origin, words.destination)) {
      unsupported.push("origin");
    }
    if (!namesDetail(words.destination, VAGUE_PLACE_WORDS, userMessages)) {
      unsupported.push("destination");
    }
  }
  if (
    !namesDetail(words.departureDate, VAGUE_DATE_WORDS, userMessages) &&
    !(sameRoute && previous?.departureDate === criteria.departureDate)
  ) {
    unsupported.push("departureDate");
  }
  if (
    criteria.returnDate &&
    !saidReturnTrip(words.returnTrip, userMessages) &&
    !(sameRoute && previous?.returnDate)
  ) {
    unsupported.push("returnTrip");
  } else if (
    criteria.returnDate &&
    !saidReturnDate(words, userMessages) &&
    !(sameRoute && previous?.returnDate === criteria.returnDate)
  ) {
    unsupported.push("returnDate");
  }
  for (const detail of ["checkedBags", "preferredTime"] as const) {
    const wasGiven =
      detail === "preferredTime" ? saidTime(words, userMessages) : wasSaid(words[detail]);
    if (!sameRoute && !wasGiven && !alreadyAsked.includes(detail)) {
      unsupported.push(detail);
    }
  }
  return unsupported;
}
