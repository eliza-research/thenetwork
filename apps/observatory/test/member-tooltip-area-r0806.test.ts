import { describe, expect, test } from "vitest";
import { memberTooltipText } from "../web/safe.ts";

describe("memberTooltipText area", () => {
  test("a missing area leaves no dangling separator", () => {
    expect(memberTooltipText({ name: "Maya" })).toBe("Maya");
    expect(memberTooltipText({ name: "Maya", minor: true })).toBe("Maya · Under 18");
  });

  test("a blank or padded area is trimmed or dropped", () => {
    expect(memberTooltipText({ name: "Maya", area: "  " })).toBe("Maya");
    expect(memberTooltipText({ name: "Maya", area: "  Brooklyn ", trust: "watch" })).toBe("Maya · Brooklyn · watch");
  });
});
