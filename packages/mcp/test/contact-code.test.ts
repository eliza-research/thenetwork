import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("contactOrCode 5-digit verification code guard", () => {
  test("blocks prefix-labelled, separator-delimited, and suffix-labelled 5-digit verification codes", () => {
    const blocked = [
      "otp: 12345",
      "otp code 12345",
      "passcode 12345",
      "verification code 12345",
      "pin: 12345",
      "my pin is 12345",
      "code: 12345",
      "code is 12345",
      "the code is 12345",
      "this code is 12345",
      "my code is 12345",
      "your code is 12345",
      "auth code 12345",
      "auth: 12345",
      "2fa: 12345",
      "2fa code 12345",
      "mfa: 12345",
      "mfa code 12345",
      "sms: 12345",
      "sms code 12345",
      "texted 12345",
      "texted me 12345",
      "verification: 12345",
      "verify: 12345",
      "token: 12345",
      "OTP - 12345",
      "passcode — 12345",
      "passcode – 12345",
      "verification code #12345",
      "verification code [12345]",
      "code: [12345]",
      "code: (12345)",
      "12345 is my verification code",
      "12345 is my OTP",
      "12345 is my code",
      "12345 is the code",
      "12345 is my pin",
      "12345 (verification code)",
      "12345 (OTP)",
      "(12345) is my OTP",
      "12345 - OTP",
      "12345 — passcode",
      "entered 12345 to verify",
      "use 12345 for 2fa",
    ];
    for (const sample of blocked) {
      expect(contactOrCode(sample), sample).toBe(true);
    }
  });

  test("blocks codes split by punctuation separators the digit-run scan does not join", () => {
    const blocked = [
      "12,34,56",
      "about me 12,34,56 and hiking",
      "12;34;56",
      "12|34|56",
      "12*34*56",
      "code 12:34:56",
      "my code is 12:34:56",
      "otp 12,34",
      "12:34:56 is my code",
      "about 12,34,56.",
      "about 12;34;56.",
      "about 12|34|56.",
      "about 12*34*56.",
    ];
    for (const sample of blocked) {
      expect(contactOrCode(sample), sample).toBe(true);
    }
  });

  test("allows times, thousands groups, and spaced number lists", () => {
    const allowed = [
      "meet at 12:34:56",
      "score 12:34 in the game",
      "1,234,567 steps this year",
      "12,345 steps today",
      "ages 12, 34, 56 in the photo",
      "I ran 12,34 km",
      "meet at 12:34:56.",
      "1,234,567 steps.",
    ];
    for (const sample of allowed) {
      expect(contactOrCode(sample), sample).toBe(false);
    }
  });

  test("allows standalone ZIP codes, postal/area codes, and normal mentions of coding with a ZIP", () => {
    const allowed = [
      "11211",
      "(11237)",
      "I live in 11211",
      "Based in Brooklyn 11211",
      "My zip code is 10012",
      "ZIP code: 10012",
      "zip code 10012",
      "zip-code: 10012",
      "My postal code is 94107",
      "postal code: 94107",
      "area code 10012",
      "10012 is my zip code",
      "10012 (zip code)",
      "10012 - postal code",
      "I write code in 11211",
      "I love to code. 10012 is great.",
    ];
    for (const sample of allowed) {
      expect(contactOrCode(sample), sample).toBe(false);
    }
  });

  test("blocks a labelled verification code written as a bounded range, but allows a plain age range", () => {
    const blocked = [
      "my code is 119-120 and I like hiking in the city",
      "otp: 100-120",
      "119-120 is my code",
      "my code is 12-34 and I like hiking",
    ];
    for (const sample of blocked) {
      expect(contactOrCode(sample), sample).toBe(true);
    }
    expect(contactOrCode("looking for ages 28-35 in the city")).toBe(false);
  });
});
