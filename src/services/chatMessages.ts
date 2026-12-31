// src/services/chatMessages.ts
// Fixed chat messages, written in code so they are always short, complete and exact.
import type {
  BookedOrder,
  CabinComfort,
  CheckoutSession,
  RankedFlight,
  ReturnFlight,
  SavedProfile,
  SupportedLanguage,
} from "../types.js";
import type { ReplyVoice } from "./arabicDialect.js";
import { CARE_PRICE_USD } from "./disruptionCare.js";
import type { TravelerDetailField } from "./travelerDetails.js";

type Texts = Record<ReplyVoice, string>;

const INTRO: Texts = {
  en: [
    "Hi, I'm Najm, your flight assistant. I can:",
    "• Find flights and compare full prices, bags included",
    "• Book your flight",
    "• Show, change or cancel your booking",
    "• Find you another flight if yours is delayed or cancelled",
  ].join("\n"),
  ar: [
    "مرحباً، أنا نجم، مساعدك لحجز الطيران. يمكنني:",
    "• البحث عن رحلات ومقارنة السعر الكامل مع الشنط",
    "• حجز رحلتك",
    "• عرض حجزك أو تغييره أو إلغاؤه",
    "• إيجاد رحلة بديلة إذا تأخرت رحلتك أو أُلغيت",
  ].join("\n"),
  gulf: [
    "هلا، أنا نجم، مساعدك لحجز الطيران. أقدر:",
    "• أدور لك رحلات وأقارن السعر الكامل مع الشنط",
    "• أحجز رحلتك",
    "• أعرض حجزك أو أغيره أو ألغيه",
    "• ألقى لك رحلة بديلة إذا تأخرت رحلتك أو انلغت",
  ].join("\n"),
  egyptian: [
    "أهلاً، أنا نجم، مساعدك لحجز الطيران. أقدر:",
    "• أدورلك على رحلات وأقارن السعر الكامل بالشنط",
    "• أحجزلك رحلتك",
    "• أعرضلك حجزك أو أغيره أو ألغيه",
    "• ألاقيلك رحلة بديلة لو رحلتك اتأخرت أو اتلغت",
  ].join("\n"),
};

/** Najm's introduction, sent once at the start of a chat. */
export function getIntro(voice: ReplyVoice): string {
  return INTRO[voice];
}

const TRIP_DETAILS = [
  "origin",
  "destination",
  "departureDate",
  "returnDate",
  "checkedBags",
  "preferredTime",
] as const;
export type TripDetail = (typeof TRIP_DETAILS)[number];

const TRIP_QUESTIONS: Record<ReplyVoice, Record<TripDetail, string>> = {
  en: {
    origin: "Departure city",
    destination: "Destination",
    departureDate: "Travel date (and return date for a round trip)",
    returnDate: "Return date",
    checkedBags: "Checked bags: none, 1 or 2?",
    preferredTime: "Preferred time: morning, afternoon, evening or any?",
  },
  ar: {
    origin: "مدينة المغادرة",
    destination: "الوجهة",
    departureDate: "تاريخ السفر (وتاريخ العودة إذا كانت ذهاب وعودة)",
    returnDate: "تاريخ العودة",
    checkedBags: "الشنط المسجلة: بدون، 1 أو 2؟",
    preferredTime: "وقت الرحلة: الصباح، الظهر، المساء أو أي وقت؟",
  },
  gulf: {
    origin: "من وين بتسافر؟",
    destination: "وين وجهتك؟",
    departureDate: "تاريخ السفر (وتاريخ الرجعة لو تبي ذهاب وعودة)",
    returnDate: "تاريخ الرجعة",
    checkedBags: "كم شنطة مسجلة تبي: بدون، 1 أو 2؟",
    preferredTime: "متى تفضل الرحلة: الصبح، الظهر، المسا أو أي وقت؟",
  },
  egyptian: {
    origin: "هتسافر منين؟",
    destination: "هتسافر على فين؟",
    departureDate: "تاريخ السفر (وتاريخ الرجوع لو رايح جاي)",
    returnDate: "تاريخ الرجوع",
    checkedBags: "كام شنطة مسجلة: من غير، 1 أو 2؟",
    preferredTime: "الرحلة إمتى: الصبح، الضهر، بالليل أو أي وقت؟",
  },
};

const TRIP_HEADING: Texts = {
  en: "To find your flight, send me:",
  ar: "للبحث عن رحلتك، أرسل لي:",
  gulf: "عشان أدور لك رحلة، أرسل لي:",
  egyptian: "عشان أدورلك على رحلة، ابعتلي:",
};

function toBullets(lines: string[]): string {
  return lines.map((line) => `• ${line}`).join("\n");
}

/** Asks for every missing trip detail in one message. */
export function askForTripDetails(missing: readonly TripDetail[], voice: ReplyVoice): string {
  const questions = TRIP_DETAILS.filter((detail) => missing.includes(detail)).map(
    (detail) => TRIP_QUESTIONS[voice][detail]
  );
  return `${TRIP_HEADING[voice]}\n${toBullets(questions)}`;
}

export const ALL_TRIP_QUESTIONS: readonly TripDetail[] = [
  "origin",
  "destination",
  "departureDate",
  "checkedBags",
  "preferredTime",
];

/**
 * Finds which optional details were already asked since the last list of options, so the
 * traveler is never asked for them twice.
 */
export function findAskedTripDetails(botMessagesNewestFirst: string[]): TripDetail[] {
  for (const message of botMessagesNewestFirst) {
    if (/\*(Option|الخيار) 1/.test(message)) return [];
    const asked = TRIP_DETAILS.filter((detail) =>
      Object.values(TRIP_QUESTIONS).some((questions) =>
        message.includes(`• ${questions[detail]}`)
      )
    );
    if (asked.length > 0) return asked;
  }
  return [];
}

// The title is worked out from the first name, so it is not in this list
const TRAVELER_QUESTIONS: Record<
  SupportedLanguage,
  Record<Exclude<TravelerDetailField, "title">, string>
> = {
  en: {
    givenName: "First name, in English letters as on the passport",
    familyName: "Family name, in English letters as on the passport",
    dateOfBirth: "Date of birth",
    email: "Email",
    passportNumber: "Passport number",
    passportExpiry: "Passport expiry date",
    nationality: "Nationality",
  },
  ar: {
    givenName: "الاسم الأول بالإنجليزي كما في الجواز",
    familyName: "اسم العائلة بالإنجليزي كما في الجواز",
    dateOfBirth: "تاريخ الميلاد",
    email: "الإيميل",
    passportNumber: "رقم الجواز",
    passportExpiry: "تاريخ انتهاء الجواز",
    nationality: "الجنسية",
  },
};

const FULL_NAME: Texts = {
  en: "Full name, in English letters as on the passport",
  ar: "الاسم الكامل بالإنجليزي كما في الجواز",
  gulf: "الاسم الكامل بالإنجليزي مثل الجواز",
  egyptian: "الاسم الكامل بالإنجليزي زي الجواز",
};

const TRAVELER_HEADING: Texts = {
  en: "To book, send me:",
  ar: "لإكمال الحجز، أرسل لي:",
  gulf: "عشان أكمل الحجز، أرسل لي:",
  egyptian: "عشان أكمل الحجز، ابعتلي:",
};

function getLanguage(voice: ReplyVoice): SupportedLanguage {
  return voice === "en" ? "en" : "ar";
}

/** Asks for every missing traveler detail in one message. Null when nothing can be asked. */
export function askForTravelerDetails(
  missing: readonly string[],
  voice: ReplyVoice
): string | null {
  const needsFullName = missing.includes("givenName") && missing.includes("familyName");
  const questions = needsFullName ? [FULL_NAME[voice]] : [];
  for (const [field, question] of Object.entries(TRAVELER_QUESTIONS[getLanguage(voice)])) {
    const isName = field === "givenName" || field === "familyName";
    if (missing.includes(field) && !(isName && needsFullName)) questions.push(question);
  }
  if (questions.length === 0) return null;
  return `${TRAVELER_HEADING[voice]}\n${toBullets(questions)}`;
}

function formatDate(iso: string, language: SupportedLanguage): string {
  return new Intl.DateTimeFormat(language === "ar" ? "ar-AE-u-nu-latn" : "en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(`${iso.slice(0, 10)}T00:00:00Z`));
}

const TITLES: Record<SupportedLanguage, Record<SavedProfile["title"], string>> = {
  en: { mr: "Mr", ms: "Ms", mrs: "Mrs" },
  ar: { mr: "السيد", ms: "الآنسة", mrs: "السيدة" },
};

const CHECK_HEADING: Texts = {
  en: "Check your details:",
  ar: "راجع بياناتك:",
  gulf: "تأكد من بياناتك:",
  egyptian: "راجع بياناتك:",
};

const CHECK_QUESTION: Texts = {
  en: "Is everything correct?",
  ar: "هل كل البيانات صحيحة؟",
  gulf: "كلها صحيحة؟",
  egyptian: "كلها صح؟",
};

/** Shows the saved traveler details, so mistakes are caught before a ticket is issued. */
export function askToCheckTravelerDetails(profile: SavedProfile, voice: ReplyVoice): string {
  const details = describeTraveler(profile, getLanguage(voice));
  return [CHECK_HEADING[voice], toBullets(details), "", CHECK_QUESTION[voice]].join("\n");
}

/** True if a reply looks like the message above, whoever wrote it. */
export function asksToCheckTravelerDetails(reply: string): boolean {
  return Object.values(CHECK_HEADING).some((heading) => reply.includes(heading));
}

function describeTraveler(profile: SavedProfile, language: SupportedLanguage): string[] {
  const ar = language === "ar";
  const lines = [
    `${ar ? "الاسم" : "Name"}: ${TITLES[language][profile.title]} ${profile.givenName} ${profile.familyName}`,
    `${ar ? "تاريخ الميلاد" : "Date of birth"}: ${formatDate(profile.dateOfBirth, language)}`,
    `${ar ? "الإيميل" : "Email"}: ${profile.email}`,
  ];
  if (profile.passportNumber) {
    lines.push(`${ar ? "رقم الجواز" : "Passport number"}: ${profile.passportNumber}`);
  }
  if (profile.passportExpiry) {
    lines.push(
      `${ar ? "انتهاء الجواز" : "Passport expiry"}: ${formatDate(profile.passportExpiry, language)}`
    );
  }
  if (profile.nationality) {
    lines.push(`${ar ? "الجنسية" : "Nationality"}: ${profile.nationality}`);
  }
  return lines;
}

const ONE_TRAVELER: Record<ReplyVoice, (name: string) => string> = {
  en: (name) =>
    `I can only book for ${name} in this chat. Other travelers can book from their own chat.\n\nIf the saved name is wrong, write "My name is" and your name as on the passport.`,
  ar: (name) =>
    `في هذه المحادثة يمكنني الحجز باسم ${name} فقط. يمكن لغيرك الحجز من محادثته الخاصة.\n\nإذا كان الاسم المحفوظ خطأ، اكتب "اسمي" ثم اسمك كما في الجواز.`,
  gulf: (name) =>
    `في هالمحادثة أقدر أحجز باسم ${name} بس. غيرك يقدر يحجز من محادثته.\n\nإذا الاسم المحفوظ غلط، اكتب "اسمي" وبعدها اسمك مثل الجواز.`,
  egyptian: (name) =>
    `في المحادثة دي أقدر أحجز باسم ${name} بس. أي حد تاني يقدر يحجز من المحادثة بتاعته.\n\nلو الاسم المحفوظ غلط، اكتب "اسمي" وبعدها اسمك زي الجواز.`,
};

/** Refuses to replace the saved traveler with someone else. */
export function explainOneTraveler(profile: SavedProfile, voice: ReplyVoice): string {
  return ONE_TRAVELER[voice](`${profile.givenName} ${profile.familyName}`);
}

const ONE_ADULT_ONLY: Texts = {
  en: "I can book for 1 adult at a time, so prices are for 1 adult only. Other adults can book from their own chat. I can't book for children yet.",
  ar: "يمكنني الحجز لشخص بالغ واحد في كل مرة، لذلك الأسعار لشخص واحد فقط. يمكن للبالغين الآخرين الحجز من محادثاتهم الخاصة. لا يمكنني الحجز للأطفال حالياً.",
  gulf: "أقدر أحجز لشخص بالغ واحد كل مرة، فالأسعار لشخص واحد بس. الكبار الثانين يقدرون يحجزون من محادثتهم. ما أقدر أحجز للأطفال للحين.",
  egyptian: "أقدر أحجز لشخص بالغ واحد كل مرة، فالأسعار لشخص واحد بس. الكبار التانيين يقدروا يحجزوا من المحادثة بتاعتهم. لسه مقدرش أحجز للأطفال.",
};

/** Puts the limit first, so a group never takes the price of one ticket for the price of all. */
export function addOneAdultNotice(reply: string, voice: ReplyVoice): string {
  return `${ONE_ADULT_ONLY[voice]}\n\n${reply}`;
}

const SEAT_CHOICE: Texts = {
  en: "You choose your seat on the payment page, just before you pay. Some airlines don't offer this online. With those, ask for your seat at check-in.",
  ar: "تختار مقعدك في صفحة الدفع، قبل أن تدفع مباشرة. بعض شركات الطيران لا توفر ذلك عبر الإنترنت، وعندها اطلب مقعدك عند تسجيل الوصول.",
  gulf: "تختار مقعدك في صفحة الدفع، قبل ما تدفع على طول. بعض شركات الطيران ما توفر هالشي أونلاين، ووقتها اطلب مقعدك عند تسجيل الوصول.",
  egyptian: "هتختار الكرسي في صفحة الدفع، قبل ما تدفع على طول. فيه شركات طيران مش بتوفر ده أونلاين، ساعتها اطلب الكرسي عند تسجيل الوصول.",
};

const SEAT_AFTER_BOOKING: Texts = {
  en: "For a ticket you already have, ask the airline or ask at check-in.",
  ar: "للتذكرة المحجوزة مسبقاً، اطلب المقعد من شركة الطيران أو عند تسجيل الوصول.",
  gulf: "للتذكرة اللي حجزتها من قبل، اطلب المقعد من شركة الطيران أو عند تسجيل الوصول.",
  egyptian: "للتذكرة اللي حجزتها قبل كده، اطلب الكرسي من شركة الطيران أو عند تسجيل الوصول.",
};

/** Answers a question about choosing seats. */
export function explainSeatChoice(voice: ReplyVoice, hasBooking: boolean): string {
  return hasBooking ? `${SEAT_CHOICE[voice]}\n\n${SEAT_AFTER_BOOKING[voice]}` : SEAT_CHOICE[voice];
}

/** Answers a seat request that came together with the trip details. */
export function addSeatNotice(reply: string, voice: ReplyVoice): string {
  return `${SEAT_CHOICE[voice]}\n\n${reply}`;
}

export function describeFareRules(
  rules: RankedFlight["fareRules"],
  language: SupportedLanguage
): string {
  const { refundable, refundFee, changeable, changePenaltySummary } = rules;
  if (language === "en") {
    return `${changePenaltySummary}, ${refundable ? `refundable${refundFee ? ` (${refundFee} fee)` : ""}` : "non-refundable"}`;
  }
  const fee = changePenaltySummary.match(/\((.+) fee\)/)?.[1];
  const change = !changeable
    ? "غير قابلة للتعديل"
    : fee && /\d/.test(fee)
      ? `قابلة للتعديل برسوم ${fee}`
      : "قابلة للتعديل بدون رسوم";
  return `${change}، ${refundable ? `قابلة للاسترداد${refundFee ? ` برسوم ${refundFee}` : ""}` : "غير قابلة للاسترداد"}`;
}

function describeLeg(leg: RankedFlight | ReturnFlight, language: SupportedLanguage): string[] {
  const ar = language === "ar";
  const moment = (iso: string) =>
    `${formatDate(iso, language)}${ar ? "،" : ","} ${iso.slice(11, 16)}`;
  const hours = Math.floor(leg.durationMinutes / 60);
  const minutes = leg.durationMinutes % 60;
  const duration = ar ? `${hours} س ${minutes} د` : `${hours}h ${minutes}m`;
  const stops =
    leg.stops === 0
      ? ar ? "مباشرة" : "direct"
      : ar ? `عدد التوقفات: ${leg.stops}` : `${leg.stops} stop${leg.stops > 1 ? "s" : ""}`;
  return ar
    ? [
        `من ${leg.originIata} إلى ${leg.destinationIata}`,
        `المغادرة: ${moment(leg.departureTime)}`,
        `الوصول: ${moment(leg.arrivalTime)}`,
        `المدة: ${duration}، ${stops}`,
        ...describeComfort(leg, language),
      ]
    : [
        `${leg.originIata} to ${leg.destinationIata}`,
        `Departure: ${moment(leg.departureTime)}`,
        `Arrival: ${moment(leg.arrivalTime)}`,
        `Duration: ${duration}, ${stops}`,
        ...describeComfort(leg, language),
      ];
}

const SEAT_TYPES: Record<
  NonNullable<CabinComfort["seat"]>,
  Record<SupportedLanguage, string>
> = {
  recliner: { en: "recliner, not a flat bed", ar: "مقعد قابل للإمالة، وليس سريراً مسطحاً" },
  angle_flat: { en: "nearly flat bed", ar: "سرير شبه مسطح" },
  lie_flat: { en: "flat bed", ar: "سرير مسطح بالكامل" },
  private_suite: { en: "private suite", ar: "جناح خاص" },
};

/** The seat and Wi-Fi of a business or first class flight. */
function describeComfort(leg: RankedFlight | ReturnFlight, language: SupportedLanguage): string[] {
  const { seat, wifi } = leg.comfort ?? {};
  const ar = language === "ar";
  const longest = leg.stops > 0 ? (ar ? " (في أطول رحلة)" : " (on the longest flight)") : "";
  const lines: string[] = [];
  if (seat) lines.push(`${ar ? "المقعد" : "Seat"}: ${SEAT_TYPES[seat][language]}${longest}`);
  if (wifi) {
    const cost = wifi === "free" ? (ar ? "مجاني" : "free") : ar ? "مدفوع" : "paid";
    lines.push(`${ar ? "الواي فاي" : "Wi-Fi"}: ${cost}${longest}`);
  }
  return lines;
}

// Duffel gives a weight for some bags sold separately, but never for included ones
const NO_BAG_WEIGHT: Texts = {
  en: "weight not given by the airline",
  ar: "لم تحدد شركة الطيران الوزن",
  gulf: "شركة الطيران ما حددت الوزن",
  egyptian: "شركة الطيران محددتش الوزن",
};

function describeBags(
  flight: RankedFlight,
  requestedBags: number,
  voice: ReplyVoice
): string[] {
  const ar = voice !== "en";
  const included = flight.checkedBagsIncluded;
  const extra = Math.max(0, requestedBags - included);
  const noWeight = NO_BAG_WEIGHT[voice];
  const lines: string[] = [];
  if (included > 0) {
    lines.push(
      ar
        ? `الشنط المسجلة المشمولة: ${included} (${noWeight})`
        : `Checked bags included: ${included} (${noWeight})`
    );
  } else {
    lines.push(ar ? "الشنط المسجلة المشمولة: لا يوجد" : "Checked bags included: none");
  }
  if (extra > 0) {
    const weight = flight.extraBagWeightKg
      ? ar ? `حتى ${flight.extraBagWeightKg} كجم للشنطة` : `up to ${flight.extraBagWeightKg} kg each`
      : noWeight;
    lines.push(ar ? `شنط إضافية: ${extra} (${weight})` : `Extra checked bags: ${extra} (${weight})`);
  }
  return lines;
}

function describePrice(flight: RankedFlight, language: SupportedLanguage): string {
  const ar = language === "ar";
  const { currency, baseFare, mandatoryBagFee, bagFeeEstimated, conciergeFee, totalTrueCost } =
    flight.trueCost;
  const money = (amount: number) => `${amount.toFixed(2)} ${currency}`;
  const estimate = bagFeeEstimated
    ? ar ? " (تقديري، لم تؤكده شركة الطيران)" : " (estimate, not confirmed by the airline)"
    : "";
  const lines = [`${ar ? "التذكرة" : "Fare"}: ${money(baseFare)}`];
  if (mandatoryBagFee > 0) {
    lines.push(`${ar ? "الشنط الإضافية" : "Extra bags"}: ${money(mandatoryBagFee)}${estimate}`);
  }
  if (conciergeFee > 0) {
    lines.push(`${ar ? "رسوم الخدمة" : "Service fee"}: ${money(conciergeFee)}`);
  }
  lines.push(`*${ar ? "الإجمالي" : "Total"}: ${money(totalTrueCost)}*${estimate}`);
  return `*${ar ? "تفاصيل السعر" : "Price details"}*\n${toBullets(lines)}`;
}

function describeFlight(
  flight: RankedFlight,
  requestedBags: number,
  heading: string,
  voice: ReplyVoice
): string {
  const language = getLanguage(voice);
  const ar = language === "ar";
  const rules = `${ar ? "الشروط" : "Rules"}: ${describeFareRules(flight.fareRules, language)}`;
  const details = [
    ...describeBags(flight, requestedBags, voice),
    rules,
    ...(flight.disruptionCare ? [ar ? "رعاية تغيّر الرحلات: مشمولة" : "Disruption care: included"] : []),
  ];
  const back = flight.returnFlight;
  if (!back) {
    return [
      `*${heading}*`,
      toBullets([...describeLeg(flight, language), ...details]),
      describePrice(flight, language),
    ].join("\n");
  }
  return [
    `*${heading}*`,
    `_${ar ? "الذهاب" : "Outbound"}_`,
    toBullets(describeLeg(flight, language)),
    `_${ar ? "العودة" : "Return"}_`,
    toBullets(describeLeg(back, language)),
    `_${ar ? "الشنط والشروط" : "Bags and rules"}_`,
    toBullets(details),
    describePrice(flight, language),
  ].join("\n");
}

const NOT_AT_REQUESTED_TIME: Record<ReplyVoice, (ranks: string) => string> = {
  en: (ranks) => `Option${ranks.length > 1 ? "s" : ""} ${ranks}: not at the time you asked for, but ranked best on price and stops.`,
  ar: (ranks) => `الخيار ${ranks}: ليس في الوقت الذي طلبته، لكنه من الأفضل في السعر والتوقفات.`,
  gulf: (ranks) => `الخيار ${ranks}: مو في الوقت اللي طلبته، بس من الأفضل في السعر والتوقفات.`,
  egyptian: (ranks) => `الخيار ${ranks}: مش في الوقت اللي طلبته، بس من الأحسن في السعر والتوقفات.`,
};

const CHOOSE_OPTION: Record<ReplyVoice, (choices: string) => string> = {
  en: (choices) => `Reply ${choices} to continue.`,
  ar: (choices) => `للمتابعة، أرسل ${choices}.`,
  gulf: (choices) => `عشان تكمل، أرسل ${choices}.`,
  egyptian: (choices) => `عشان تكمل، ابعت ${choices}.`,
};

/** Lists the options with the airline name only; flight numbers appear on the ticket. */
export function formatFlightOptions(
  flights: RankedFlight[],
  requestedBags: number,
  voice: ReplyVoice
): string {
  const ar = voice !== "en";
  const parts = flights.map((flight) =>
    describeFlight(
      flight,
      requestedBags,
      `${ar ? "الخيار" : "Option"} ${flight.rank}: ${flight.airlineName}`,
      voice
    )
  );
  const wrongTime = flights.filter((flight) => flight.outsidePreferredTime);
  if (wrongTime.length > 0) {
    const ranks = wrongTime.map((flight) => flight.rank).join(ar ? " و" : " and ");
    parts.unshift(NOT_AT_REQUESTED_TIME[voice](ranks));
  }
  const choices = flights.map((flight) => `*${flight.rank}*`).join(ar ? " أو " : " or ");
  parts.push(CHOOSE_OPTION[voice](choices));
  return parts.join("\n\n");
}

const CONTINUE_TO_BOOKING: Texts = {
  en: "Do you want to continue to booking?",
  ar: "هل تريد المتابعة للحجز؟",
  gulf: "تبي تكمل الحجز؟",
  egyptian: "تحب تكمل الحجز؟",
};

/** Describes the flight the traveler already picked. */
export function formatSelectedFlight(
  flight: RankedFlight,
  requestedBags: number,
  voice: ReplyVoice
): string {
  const details = describeFlight(flight, requestedBags, flight.airlineName, voice);
  return `${details}\n\n${CONTINUE_TO_BOOKING[voice]}`;
}

const FLIGHT_GONE: Texts = {
  en: "That flight is no longer available. Send me another date to search.",
  ar: "هذه الرحلة لم تعد متاحة. أرسل تاريخاً آخر لأبحث لك.",
  gulf: "هالرحلة ما عادت متوفرة. أرسل لي تاريخ ثاني وأدور لك.",
  egyptian: "الرحلة دي مبقتش متاحة. ابعتلي تاريخ تاني وأنا أدورلك.",
};

const ALTERNATIVES_HEADING: Texts = {
  en: "That flight is no longer available. These are available now:",
  ar: "هذه الرحلة لم تعد متاحة. هذه الخيارات المتاحة الآن:",
  gulf: "هالرحلة ما عادت متوفرة. هذي الخيارات المتوفرة الحين:",
  egyptian: "الرحلة دي مبقتش متاحة. دي الخيارات المتاحة دلوقتي:",
};

/** Tells the traveler the picked flight is gone and shows the other options. */
export function formatAlternatives(
  flights: RankedFlight[],
  requestedBags: number,
  voice: ReplyVoice
): string {
  if (flights.length === 0) return FLIGHT_GONE[voice];
  return `${ALTERNATIVES_HEADING[voice]}\n\n${formatFlightOptions(flights, requestedBags, voice)}`;
}

// The Arabic button on the checkout page says "تأكيد والدفع"
const PAY_INSTRUCTION: Texts = {
  en: "Nothing is booked yet. To pay and get your ticket, open the link and tap *Confirm & Pay*:",
  ar: "لم يتم الحجز بعد. للدفع وإصدار التذكرة، افتح الرابط واضغط *تأكيد والدفع*:",
  gulf: "ما تم الحجز للحين. عشان تدفع وتصدر التذكرة، افتح الرابط واضغط *تأكيد والدفع*:",
  egyptian: "الحجز لسه ماتمش. عشان تدفع والتذكرة تطلع، افتح الرابط واضغط *تأكيد والدفع*:",
};

const LINK_FAILED: Texts = {
  en: "I couldn't create the payment link, and nothing is booked. Please send me the option number again.",
  ar: "تعذر إنشاء رابط الدفع، ولم يتم حجز أي شيء. أرسل لي رقم الخيار مرة أخرى من فضلك.",
  gulf: "ما قدرت أسوي رابط الدفع، وما تم حجز أي شي. ارسل لي رقم الخيار مرة ثانية لو سمحت.",
  egyptian: "معرفتش أعمل رابط الدفع، ومفيش حاجة اتحجزت. ابعتلي رقم الاختيار تاني لو سمحت.",
};

export function explainLinkFailed(voice: ReplyVoice): string {
  return LINK_FAILED[voice];
}

const LINK_EXPIRY: Record<ReplyVoice, (time: string) => string> = {
  en: (time) => `The link works until ${time} Dubai time.`,
  ar: (time) => `الرابط صالح حتى ${time} بتوقيت دبي.`,
  gulf: (time) => `الرابط شغال لين ${time} بتوقيت دبي.`,
  egyptian: (time) => `الرابط شغال لحد ${time} بتوقيت دبي.`,
};

/** Sent after the airline has issued the ticket. Shows every flight of the trip. */
export function formatBookingConfirmation(
  order: BookedOrder,
  language: SupportedLanguage
): string {
  const ar = language === "ar";
  const { flight, passenger } = order;
  const back = flight.returnFlight;
  const seats = flight.seats ?? [];
  const seatList = seats
    .map(({ designator, originIata, destinationIata }) =>
      seats.length > 1 ? `${designator} (${originIata}-${destinationIata})` : designator
    )
    .join(ar ? "، " : ", ");
  const flightNumber = (number: string) => `${ar ? "رقم الرحلة" : "Flight number"}: ${number}`;
  return [
    `*${ar ? "تم حجز رحلتك" : "Your flight is booked"}*`,
    toBullets([
      `${ar ? "رقم الحجز" : "Booking number"}: *${order.bookingReferencePNR}*`,
      `${ar ? "المسافر" : "Traveler"}: ${passenger.givenName} ${passenger.familyName}`,
      `${ar ? "شركة الطيران" : "Airline"}: ${flight.airlineName}`,
      ...(seatList ? [`${ar ? "المقعد" : seats.length > 1 ? "Seats" : "Seat"}: ${seatList}`] : []),
      ...(flight.disruptionCare
        ? [ar ? "رعاية تغيّر الرحلات: مشمولة" : "Disruption care: included"]
        : []),
      `${ar ? "الإجمالي" : "Total"}: ${order.totalPaid.toFixed(2)} ${order.currency}`,
    ]),
    "",
    `*${back ? (ar ? "الذهاب" : "Outbound") : ar ? "الرحلة" : "Flight"}*`,
    toBullets([flightNumber(flight.flightNumber), ...describeLeg(flight, language)]),
    ...(back
      ? [
          "",
          `*${ar ? "العودة" : "Return"}*`,
          toBullets([flightNumber(back.flightNumber), ...describeLeg(back, language)]),
        ]
      : []),
    "",
    ar
      ? "لعرض حجزك أو تغييره أو إلغائه، راسلني هنا."
      : "To see, change or cancel your booking, message me here.",
  ].join("\n");
}

/** Facts about disruption care for the agents' instructions. */
export const CARE_FACTS = `Disruption care is an optional extra for $${CARE_PRICE_USD}, added only by the traveler on the payment page. It is included in business and first class. With it, if the airline cancels the flight or delays it by 2 hours or more, the new flight has no Najm service fee. Without it, they still get a message from Najm with up to 2 other flights, and pay our normal service fee on the new ticket. It is not insurance: they always pay for the new ticket, and the refund for the old one depends on the airline's rules. Explain it only when they ask about it, or about delays and cancellations. Never say you added it.`;

const SEATS_ON_PAGE: Texts = {
  en: "You can choose your seat on the same page, before you pay.",
  ar: "يمكنك اختيار مقعدك في الصفحة نفسها قبل الدفع.",
  gulf: "تقدر تختار مقعدك في نفس الصفحة قبل ما تدفع.",
  egyptian: "تقدر تختار الكرسي في نفس الصفحة قبل ما تدفع.",
};

const NO_SEATS_ON_PAGE: Texts = {
  en: "This flight has no seat choice here. Ask the airline for your seat at check-in.",
  ar: "لا يتوفر اختيار المقعد لهذه الرحلة هنا. اطلب مقعدك من شركة الطيران عند تسجيل الوصول.",
  gulf: "هالرحلة ما فيها اختيار مقعد هنا. اطلب مقعدك من شركة الطيران عند تسجيل الوصول.",
  egyptian: "الرحلة دي مفيهاش اختيار كرسي هنا. اطلب الكرسي من شركة الطيران عند تسجيل الوصول.",
};

/** The checkout link message. Nothing is booked until the traveler confirms on that page. */
export function formatCheckoutLink(
  checkout: Pick<CheckoutSession, "flightSummary" | "checkoutUrl" | "expiresAt">,
  traveler: SavedProfile,
  voice: ReplyVoice,
  askedForSeat = false
): string {
  const flight = checkout.flightSummary;
  const seatLine = flight.seatsOffered
    ? SEATS_ON_PAGE[voice]
    : flight.seatsOffered === false && askedForSeat
      ? NO_SEATS_ON_PAGE[voice]
      : null;
  const until = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dubai",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(checkout.expiresAt));
  return [
    describeFlight(
      flight,
      flight.requestedCheckedBags ?? flight.checkedBagsIncluded,
      flight.airlineName,
      voice
    ),
    "",
    `*${voice === "en" ? "Traveler" : "المسافر"}*`,
    toBullets(describeTraveler(traveler, getLanguage(voice))),
    "",
    PAY_INSTRUCTION[voice],
    checkout.checkoutUrl,
    LINK_EXPIRY[voice](until),
    ...(seatLine ? [seatLine] : []),
  ].join("\n");
}
