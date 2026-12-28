// src/scripts/testChatMessages.ts
import assert from "node:assert/strict";
import { resolveReplyVoice } from "../services/arabicDialect.js";
import {
  ALL_TRIP_QUESTIONS,
  askForTravelerDetails,
  askForTripDetails,
  findAskedTripDetails,
  formatFlightOptions,
  getIntro,
} from "../services/chatMessages.js";
import {
  combineMessages,
  createMemoryInboxStore,
  createMessageInbox,
} from "../services/messageInbox.js";
import { checkTravelerDetails } from "../services/travelerDetails.js";
import type { RankedFlight, SavedProfile } from "../types.js";

const VOICES = ["en", "ar", "gulf", "egyptian"] as const;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function testMessages() {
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

async function main() {
  testMessages();
  testTitleCorrection();
  await testInbox();
  console.log("All chat message tests passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
