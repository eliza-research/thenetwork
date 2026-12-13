import { describe, expect, test } from "vitest";
import { memberTooltipText } from "../web/safe.ts";

describe("memberTooltipText trust casing", () => {
  test("capitalised and padded trust markers show", () => {
    expect(memberTooltipText({ name: "Maya", area: "Soho", trust: "Hold" })).toBe("Maya · Soho · hold");
    expect(memberTooltipText({ name: "Maya", area: "Soho", trust: " watch " })).toBe("Maya · Soho · watch");
    expect(memberTooltipText({ name: "Maya", area: "Soho", trust: "hold" })).toBe("Maya · Soho · hold");
  });
});
