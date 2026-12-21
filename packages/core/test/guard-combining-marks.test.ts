import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Combining marks render on the character before them, so a phone number
// split by one still reads as a plain number. plain() stripped only Mn
// (non-spacing marks such as accents); Me (enclosing marks: U+20DD circle,
// U+20DE square, U+20E0) and Mc (spacing marks: Devanagari U+093E, Bengali
// U+09BE vowel signs) survived and broke the contact patterns' digit runs.
describe("LeakGuard contact details split by enclosing or spacing combining marks", () => {
  test.each([
    "call 2125\u20dd550102 now",
    "call 21255\u20de50102 now",
    "call 21255\u20e050102 now",
    "call 2125\u093e550102 now",
    "call 21255\u09be50102 now",
    "call +1 2125\u20dd550102 now",
    "call 555\u20dd0102 now",
    "call 21\u20dd25\u20de550102 now",
    "call 2125\u20dd5\u093e50102 now",
  ])("blocks a phone number split by a combining mark: %s", text => {
    expect(findLeaks(text)).toContain("contact:phone");
  });

  test("blocks a URL split by an enclosing mark", () => {
    expect(findLeaks("see example\u20dd.com/x ok")).toContain("contact:url");
  });

  test("blocks a URL whose TLD carries a spacing mark", () => {
    expect(findLeaks("see example.c\u093eom ok")).toContain("contact:url");
  });

  test("blocks a street address whose suffix carries a spacing mark", () => {
    expect(findLeaks("at 123 Bedford A\u093eve ok")).toContain("contact:street_address");
  });

  test.each([
    "Your order #1234567890 is confirmed.",
    "class of 2020 2021 2022 2023",
    "room 2125 is free",
    "see you at the park at five",
    "मुझे किताब पढ़नी है",
  ])("keeps non-contact text clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });

  test("still matches a non-Latin fact written with spacing marks", () => {
    expect(findLeaks("मुझे किताब पढ़नी है", { facts: ["किताब पढ़नी"] }).length).toBeGreaterThan(0);
  });
});
