import { describe, expect, test } from "vitest";
import { relayMinorAge } from "../src/policy.ts";

describe("relay minor fractional age", () => {
  test("a joinable minor half age supplies the whole years", () => {
    expect(relayMinorAge("i'm 17.5", true)).toBe(17);
    expect(relayMinorAge("i'm 17 and a half", true)).toBe(17);
    expect(relayMinorAge("i'm 17 and 6 months", true)).toBe(17);
    expect(relayMinorAge("i'm 13.5", true)).toBe(13);
  });

  test("height, quoted and under-13 loose readings stay clean", () => {
    expect(relayMinorAge("i'm 5.5", true)).toBeUndefined();
    expect(relayMinorAge("i'm 17.5 cm", true)).toBeUndefined();
    expect(relayMinorAge('she said "i\'m 17.5"', true)).toBeUndefined();
    expect(relayMinorAge("i'm 12.5", true)).toBeUndefined();
    expect(relayMinorAge("i'm 17.5 years old", true)).toBe(17);
    expect(relayMinorAge("i'm 12 and 11 months", true)).toBeUndefined();
    expect(relayMinorAge("i'm 12 and 11 months old", true)).toBe(12);
    expect(relayMinorAge("i'm 17.5 feet", true)).toBeUndefined();
  });
});
