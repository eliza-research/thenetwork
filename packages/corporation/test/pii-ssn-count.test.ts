import { describe, expect, test } from "vitest";
import { countSignalPiiMatches } from "../src/self-evolution.ts";

describe("countSignalPiiMatches SSN counting", () => {
  test("one SSN is one match, not a phone match as well", () => {
    expect(countSignalPiiMatches(["ssn 123-45-6789 on file"])).toBe(1);
    expect(countSignalPiiMatches(["123-45-6789", "987-65-4321"])).toBe(2);
  });
  test("separate email, phone and SSN values still count separately", () => {
    expect(countSignalPiiMatches(["call 415-555-0100"])).toBe(1);
    expect(countSignalPiiMatches(["a@example.com and 123-45-6789"])).toBe(2);
    expect(countSignalPiiMatches(["123-45-6789 or 415-555-0100"])).toBe(2);
    expect(countSignalPiiMatches(["no personal data here"])).toBe(0);
  });
});
