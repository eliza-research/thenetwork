import { describe, expect, test } from "vitest";
import { outputLeaks, passesOutputGate } from "../src/leaks.ts";

// `allow` names booking links and venue contact details exempted from the
// contact checks. The guard honoured it, but the separate phone/email scan
// in outputLeaks did not, so an allowed venue phone or email was withheld
// anyway as phone_pattern / email_pattern.
describe("output leak gate: allowed contact details", () => {
  test("an allowed venue phone passes", () => {
    const text = "Call the venue at 212-555-0102 to book.";
    expect(outputLeaks(text, { allow: ["212-555-0102"] })).toEqual([]);
    expect(passesOutputGate(text, { allow: ["212-555-0102"] })).toBe(true);
  });

  test("an allowed venue email passes", () => {
    const text = "Write to events@example.com to book.";
    expect(outputLeaks(text, { allow: ["events@example.com"] })).toEqual([]);
    expect(passesOutputGate(text, { allow: ["events@example.com"] })).toBe(true);
  });

  test("the same phone without the allowance is still withheld", () => {
    const text = "Call the venue at 212-555-0102 to book.";
    expect(outputLeaks(text)).toContain("phone_pattern");
    expect(passesOutputGate(text)).toBe(false);
  });

  test("a second, unallowed phone beside an allowed one is still withheld", () => {
    const text = "Call the venue at 212-555-0102 or 212-555-0199 to book.";
    const leaks = outputLeaks(text, { allow: ["212-555-0102"] });
    expect(leaks).toContain("phone_pattern");
    expect(passesOutputGate(text, { allow: ["212-555-0102"] })).toBe(false);
  });
});
