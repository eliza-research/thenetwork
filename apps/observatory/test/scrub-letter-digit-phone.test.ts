import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText letter-digit phone masking", () => {
  test("masks a phone with letter O/l/i standing in for digits, whole", () => {
    // The leak guard reads these as phones (core guard.ts contactVariants turns
    // O/l/i inside a number back into 0/1), so the staff console must not show
    // them whole or leave the letter-digit group behind a partial mask.
    expect(scrubText("call 212-555-O1O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 2l2-555-0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 212 555 01O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call +1 (212) 555-O1O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 212.555.O1O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 212555O1O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 555-O1O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call (555) O1O2 tonight", false)).toBe("call [phone] tonight");
  });

  test("leaves ordinary prose, short codes, and reveal mode alone", () => {
    expect(scrubText("room 101 is on floor 2", false)).toBe("room 101 is on floor 2");
    expect(scrubText("order 123O456 shipped", false)).toBe("order 123O456 shipped");
    expect(scrubText("version 1.2.3 shipped on 2026.12.11", false))
      .toBe("version 1.2.3 shipped on 2026.12.11");
    expect(scrubText("call 212-555-O1O2 tonight", true)).toBe("call 212-555-O1O2 tonight");
  });
});
