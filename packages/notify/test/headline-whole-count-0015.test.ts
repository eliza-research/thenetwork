import { describe, expect, test } from "vitest";
import { headline } from "../src/compose.ts";

describe("headline count", () => {
  test("a fractional, negative or non-finite count reads as whole updates", () => {
    expect(headline(1)).toBe("You have a new update from The Network.");
    expect(headline(3)).toBe("You have 3 new updates from The Network.");
    expect(headline(2.9)).toBe("You have 2 new updates from The Network.");
    expect(headline(-1)).toBe("You have 0 new updates from The Network.");
    expect(headline(NaN)).toBe("You have 0 new updates from The Network.");
  });
});
