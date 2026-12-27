import { describe, expect, test } from "vitest";
import { scrubText } from "../src/scrub.ts";

describe("scrubText phones written with O/l/i for digits", () => {
  test("masks the whole phone-shaped run", () => {
    expect(scrubText("call 212-555-O1O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 2l2-555-0102 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call +1 212-555-O1O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call 555-O1O2 tonight", false)).toBe("call [phone] tonight");
    expect(scrubText("call (212) 555-O1O2 tonight", false)).toBe("call [phone] tonight");
  });

  test("leaves prose, short codes and reveal mode untouched", () => {
    expect(scrubText("room 101 is on floor 2", false)).toBe("room 101 is on floor 2");
    expect(scrubText("order 123O456 shipped", false)).toBe("order 123O456 shipped");
    expect(scrubText("version 1.2.3-lol", false)).toBe("version 1.2.3-lol");
    expect(scrubText("call 212-555-O1O2", true)).toBe("call 212-555-O1O2");
  });
});
