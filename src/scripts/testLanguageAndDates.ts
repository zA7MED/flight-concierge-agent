// src/scripts/testLanguageAndDates.ts
import assert from "node:assert/strict";
import { detectMessageLanguage, getDubaiToday } from "../agents/searchAgent.js";
import { resolveArabicDialect } from "../services/arabicDialect.js";
import type { SavedProfile } from "../types.js";

const withNationality = (nationality: string) =>
  ({ nationality }) as unknown as SavedProfile;

// Dubai is UTC+4, so its date changes at 20:00 UTC
assert.equal(getDubaiToday(new Date("2026-12-25T19:59:00Z")), "2026-12-25");
assert.equal(getDubaiToday(new Date("2026-12-25T20:00:00Z")), "2026-12-26");

const gulf = "أبغى رحلة لإسطنبول";
const egyptian = "عايز طيارة من القاهرة لدبي بعد بكرة بليل من غير ترانزيت بشنطة";
const neutral = "من الرياض بعد بكرة بدون شنط";

assert.equal(resolveArabicDialect([gulf], null), "gulf");
assert.equal(resolveArabicDialect(["ابي رحلة من دبي للندن بكرة الصبح مع شنطة"], null), "gulf");
assert.equal(resolveArabicDialect([egyptian], null), "egyptian");
assert.equal(resolveArabicDialect([neutral], null), null);

// The traveler's words win over nationality, and a neutral follow-up keeps the dialect
assert.equal(resolveArabicDialect([egyptian], withNationality("AE")), "egyptian");
assert.equal(resolveArabicDialect([neutral, gulf], withNationality("EG")), "gulf");
assert.equal(resolveArabicDialect([neutral], withNationality("EG")), "egyptian");
assert.equal(resolveArabicDialect([neutral], withNationality("AE")), "gulf");

assert.equal(resolveArabicDialect(["ابا اروح الكويت باجر مع جنطة"], null), "gulf");

// "ايه" is "yes" in the Gulf and "what" in Egypt
assert.equal(resolveArabicDialect(["ايه صح", gulf], null), "gulf");
assert.equal(resolveArabicDialect(["إيه", egyptian], null), "egyptian");
assert.equal(resolveArabicDialect(["السعر ده ايه", neutral], null), "egyptian");

// Short replies keep the conversation's language; real sentences set it
for (const reply of ["1", "Option 1", "option 2.", "ok", "DXB", "١"]) {
  assert.equal(detectMessageLanguage(reply, "ar"), "ar", reply);
}
assert.equal(detectMessageLanguage("Option 1", "en"), "en");
assert.equal(detectMessageLanguage("Find me a flight to London", "ar"), "en");
assert.equal(detectMessageLanguage("ابي flight من Dubai الى London", "en"), "ar");

// Details in English letters, which Najm asks for, keep an Arabic chat in Arabic
for (const details of [
  "Mr Omar Khaled, 5 March 1992, omar@example.com",
  "Omar Khaled",
  "Name: Sara May Ali\nDate of birth: 05/03/1992\nEmail: book.flight.to@example.com",
  "omar@example.com",
  "Emirates",
  "A1234567",
]) {
  assert.equal(detectMessageLanguage(details, "ar"), "ar", details);
  assert.equal(detectMessageLanguage(details, "en"), "en", details);
}
for (const sentence of [
  "My name is Omar Khaled",
  "yes please",
  "Dubai to London tomorrow",
  "I’m Omar",
  "cancel",
  "Is that correct?",
  "english please",
]) {
  assert.equal(detectMessageLanguage(sentence, "ar"), "en", sentence);
}

console.log("All dialect and Dubai date tests passed.");
