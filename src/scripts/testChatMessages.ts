// src/scripts/testChatMessages.ts
import assert from "node:assert/strict";
import { resolveReplyVoice } from "../services/arabicDialect.js";
import {
  ALL_TRIP_QUESTIONS,
  askForTravelerDetails,
  askForTripDetails,
  askToCheckTravelerDetails,
  findAskedTripDetails,
  formatBookingConfirmation,
  formatFlightOptions,
  getIntro,
} from "../services/chatMessages.js";
import {
  combineMessages,
  createMemoryInboxStore,
  createMessageInbox,
} from "../services/messageInbox.js";
import {
  checkTravelerDetails,
  contradictsProfile,
  type TravelerDetails,
} from "../services/travelerDetails.js";
import { asksForPerson, getSupportReply, SUPPORT_EMAIL } from "../services/support.js";
import { asksForGroup } from "../services/travelerEvidence.js";
import type { BookedOrder, RankedFlight, SavedProfile } from "../types.js";

const VOICES = ["en", "ar", "gulf", "egyptian"] as const;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const flight = {
  rank: 1,
  airlineName: "Emirates",
  flightNumber: "EK001",
  originIata: "DXB",
  destinationIata: "LHR",
  departureTime: "2027-01-08T07:45:00",
  arrivalTime: "2027-01-08T12:05:00",
  durationMinutes: 440,
  stops: 0,
  checkedBagsIncluded: 1,
  extraBagWeightKg: 23,
  fareRules: { refundable: true, refundFee: "40.00 USD", changeable: true, changePenaltySummary: "Changeable (50 USD fee)" },
  trueCost: {
    baseFare: 300, mandatoryBagFee: 20, conciergeFee: 5, totalTrueCost: 325, currency: "USD",
  },
} as unknown as RankedFlight;
const roundTrip = {
  ...flight,
  returnFlight: {
    flightNumber: "EK002",
    originIata: "LHR",
    destinationIata: "DXB",
    departureTime: "2027-01-15T14:20:00",
    arrivalTime: "2027-01-16T01:15:00",
    durationMinutes: 415,
    stops: 0,
  },
} as RankedFlight;

function testMessages() {
  for (const voice of VOICES) {
    assert.match(getIntro(voice), /Najm|نجم/);

    const options = formatFlightOptions([flight], 2, voice);
    assert.ok(options.includes("Emirates") && !options.includes("EK001"), "airline name only");
    assert.match(options, /23 (kg|كجم)/);
    assert.ok(options.includes("40.00 USD"), "the refund fee is shown");
    assert.match(options, /Price details|تفاصيل السعر/);
    assert.doesNotMatch(options, /true cost|الحقيقي/i);

    // One bulleted message asks for everything, and the bot remembers what it asked
    const questions = askForTripDetails(ALL_TRIP_QUESTIONS, voice);
    assert.equal(questions.split("\n• ").length - 1, 5);
    assert.deepEqual(findAskedTripDetails([questions]), [...ALL_TRIP_QUESTIONS]);
    assert.deepEqual(findAskedTripDetails([options, questions]), [], "a new trip is asked again");

    // Name and passport are asked for together; the title is never asked for
    const fields = [
      "title", "givenName", "familyName", "dateOfBirth", "email",
      "passportNumber", "passportExpiry", "nationality",
    ];
    const details = askForTravelerDetails(fields, voice)!;
    assert.equal(details.split("\n• ").length - 1, 6);
    assert.doesNotMatch(details, /title|\bmr\b|اللقب/i);
    assert.equal(askForTravelerDetails(["title"], voice), null);
  }

  const session = { language: "ar" as const, savedProfile: null };
  assert.equal(resolveReplyVoice({ ...session, userMessages: ["عايز احجز"] }), "egyptian");
  assert.equal(resolveReplyVoice({ ...session, userMessages: ["ابي احجز"] }), "gulf");
  assert.equal(resolveReplyVoice({ ...session, userMessages: ["أريد الحجز"] }), "ar");
  assert.equal(resolveReplyVoice({ ...session, language: "en" }), "en");
}

function testTitleCorrection() {
  const profile = { title: "mr", givenName: "Nour", familyName: "Ali" } as SavedProfile;
  const check = (message: string, details = {}) =>
    checkTravelerDetails({ title: "ms", ...details }, profile, [message], Date.now());
  assert.equal(check("I'm female").accepted.title, "ms");
  assert.equal(check("أنا أنثى").accepted.title, "ms");
  assert.equal(check("yes").accepted.title, undefined);
  assert.equal(
    check("book for Ms Sara", { givenName: "Sara" }).accepted.title, undefined,
    "someone else's title never replaces the traveler's own"
  );
}

function testCorrections() {
  const profile = {
    title: "mr", givenName: "Omar", familyName: "Khaled", dateOfBirth: "1992-11-03",
    email: "omar@example.com", passportNumber: "A1234567", nationality: "EG",
  } as SavedProfile;
  const check = (messages: string[], details: TravelerDetails) =>
    checkTravelerDetails(details, profile, messages, Date.now());

  // The traveler wrote the new value just now, in English or Arabic, or in the message before
  for (const [messages, details] of [
    [["it's the 4th not the 3rd"], { dateOfBirth: "1992-11-04" }],
    [["لا، تاريخ ميلادي ٤ نوفمبر"], { dateOfBirth: "1992-11-04" }],
    [["yes change it", "should be omar.k@example.com"], { email: "omar.k@example.com" }],
    [["it's Omer"], { givenName: "Omer" }],
    [["family name is Khalid"], { familyName: "Khalid" }],
    [["the other way around: Khaled Omar"], { givenName: "Khaled", familyName: "Omar" }],
    [["my name is Ahmed Samir"], { givenName: "Ahmed", familyName: "Samir" }],
    [["اسمي Ahmed Samir"], { givenName: "Ahmed", familyName: "Samir" }],
    [["passport is B7654321"], { passportNumber: "B7654321" }],
  ] as Array<[string[], TravelerDetails]>) {
    assert.deepEqual(check(messages, details).accepted, details, messages[0]);
  }
  // Correcting the name may change the title that was worked out from it
  assert.equal(check(["my name is Sara Khaled"], { title: "ms", givenName: "Sara" }).accepted.title, "ms");

  // The model may not change details on its own, or replace the traveler with someone else
  assert.deepEqual(check(["yes"], { email: "x@example.com" }).notCorrected, ["email"]);
  assert.deepEqual(check(["born 4/11/2020"], { dateOfBirth: "2020-11-04" }).invalid, ["dateOfBirth"]);
  for (const [message, details] of [
    ["book for Sara Ali", { givenName: "Sara", familyName: "Ali" }],
    ["my wife's email is sara@example.com", { email: "sara@example.com" }],
    ["احجز لزوجتي, sara@example.com", { email: "sara@example.com" }],
  ] as Array<[string, TravelerDetails]>) {
    const result = check([message], details);
    assert.deepEqual([result.otherTraveler, result.accepted], [true, {}], message);
  }

  // A reply may not show details that were not saved
  assert.equal(contradictsProfile("• Date of birth: 4 November 1992", profile), true);
  assert.equal(contradictsProfile("• تاريخ الميلاد: ٤ نوفمبر ١٩٩٢", profile), true);
  assert.equal(contradictsProfile("I changed your email to *x@example.com*.", profile), true);
  assert.equal(contradictsProfile(askToCheckTravelerDetails(profile, "en"), profile), false);
  assert.equal(contradictsProfile("Departure: 20 January 2027, 14:42", profile), false);
}

function testGroups() {
  for (const message of [
    "Dubai to London for 2 adults and 1 child", "me and my wife want to fly to London", "3 of us",
    "ابي رحلة لندن مع عيالي", "رحلة لشخصين", "انا ومراتي رايحين دبي", "٣ أشخاص", "معانا طفل",
  ]) {
    assert.equal(asksForGroup([message]), true, message);
  }
  for (const message of [
    "Dubai to London on 20 January, 2 bags", "Business class from Riyadh to Istanbul with 2 checked bags please",
    "ابي رحلة من دبي للندن مع شنطتين", "عايز اسافر لوحدي", "1 adult", "my family name is Ali",
  ]) {
    assert.equal(asksForGroup([message]), false, message);
  }
}

function testConfirmation() {
  const order = {
    bookingReferencePNR: "ABC123", totalPaid: 460, currency: "USD",
    passenger: { givenName: "Omar", familyName: "Khaled" },
    flight: roundTrip,
  } as unknown as BookedOrder;
  for (const language of ["en", "ar"] as const) {
    const text = formatBookingConfirmation(order, language);
    for (const leg of [roundTrip, roundTrip.returnFlight!]) {
      assert.ok(text.includes(leg.flightNumber) && text.includes(leg.departureTime.slice(11, 16)));
    }
    assert.ok(text.includes("ABC123"));
    assert.doesNotMatch(text, /24\/7|monitor|نراقب|Duffel|🎉/i);
  }
}

async function testInbox() {
  assert.equal(combineMessages(["hi", "book", "hi"]), "hi\nbook");
  assert.equal(combineMessages(["hi", "reset"]), "reset");

  // Two quick messages get one reply that covers both
  const answered: string[] = [];
  let inbox = createMessageInbox(createMemoryInboxStore(), 30, 5);
  const answer = async (text: string) => {
    answered.push(text);
    return true;
  };
  await Promise.all([
    inbox.answerOnce("p", "hello I want to book", answer),
    wait(10).then(() => inbox.answerOnce("p", "hi I want to book", answer)),
    inbox.answerOnce("other", "hi", answer),
  ]);
  assert.deepEqual(answered.sort(), ["hello I want to book\nhi I want to book", "hi"]);

  // A message sent while the bot is thinking replaces the unsent reply...
  const sent: string[] = [];
  inbox = createMessageInbox(createMemoryInboxStore(), 5, 5);
  const search = async (text: string, isOutdated: () => Promise<boolean>) => {
    await wait(60);
    if (await isOutdated()) return false;
    sent.push(text);
    return true;
  };
  await Promise.all([
    inbox.answerOnce("p", "from Dubai", search),
    wait(30).then(() => inbox.answerOnce("p", "to London", search)),
  ]);
  assert.deepEqual(sent, ["from Dubai\nto London"]);

  // ...but a booking step is never dropped or repeated: the next message waits for it
  const steps: string[] = [];
  const booking = async (text: string) => {
    steps.push(`start ${text}`);
    await wait(60);
    steps.push(`end ${text}`);
    return true;
  };
  await Promise.all([
    inbox.answerOnce("p", "confirm", booking),
    wait(30).then(() => inbox.answerOnce("p", "thanks", booking)),
  ]);
  assert.deepEqual(steps, ["start confirm", "end confirm", "start thanks", "end thanks"]);

  // A failed answer does not block the next message
  await assert.rejects(inbox.answerOnce("p", "x", async () => { throw new Error("model down"); }));
  await inbox.answerOnce("p", "again", answer);
  assert.equal(answered.at(-1), "again");

  // Messages WhatsApp sends again are ignored; a broken database still gets a reply
  assert.equal(await inbox.markReceived("wamid.1"), true);
  assert.equal(await inbox.markReceived("wamid.1"), false);
  const fail = async () => { throw new Error("database down"); };
  const broken = createMessageInbox(
    { markReceived: fail, add: fail, list: fail, removeUpTo: fail, lock: fail }, 0
  );
  assert.equal(await broken.markReceived("wamid.2"), true);
  await broken.answerOnce("p", "still answered", answer);
  assert.equal(answered.at(-1), "still answered");
}

function testSupport() {
  for (const message of [
    "I want to talk to a real person",
    "can I speak with someone?",
    "connect me to an agent",
    "customer service please",
    "how do I contact you",
    "ابي اكلم موظف",
    "أبغى أتواصل مع خدمة العملاء",
    "عايز اكلم حد",
    "ممكن اتكلم مع شخص حقيقي؟",
    "حولني على موظف",
  ]) {
    assert.ok(asksForPerson(message), message);
  }
  for (const message of [
    "1",
    "Dubai to London on Sunday with 1 bag",
    "a flight for one person",
    "my email is test@example.com",
    "does the airline support extra bags?",
    "ابي رحلة يوم الأحد من دبي للرياض",
    "ابي اكلمك عن رحلة الأحد",
    "تذكرة لشخص واحد",
    "عايز رحلة بكرة",
  ]) {
    assert.ok(!asksForPerson(message), message);
  }
  for (const voice of VOICES) assert.ok(getSupportReply(voice).includes(SUPPORT_EMAIL));
}

async function main() {
  testSupport();
  testMessages();
  testTitleCorrection();
  testCorrections();
  testGroups();
  testConfirmation();
  await testInbox();
  console.log("All chat message tests passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
