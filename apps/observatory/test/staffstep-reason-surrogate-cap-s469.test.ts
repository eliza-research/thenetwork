import { describe, expect, test } from "vitest";
import { reasonOf } from "../src/staffSteps.ts";

describe("staff step audit reason cap", () => {
  test("a character outside the BMP at the cap is not cut in half", () => {
    const reason = reasonOf({ reason: `${"a".repeat(499)}\u{1F600}tail` });
    expect(reason).toBe("a".repeat(499));
  });
  test("a short reason still reads trimmed", () => {
    expect(reasonOf({ note: "  checked  " })).toBe("checked");
    expect(reasonOf({ reason: "   " })).toBeUndefined();
  });
});
