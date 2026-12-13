import { expect, test } from "vitest";
import { memberTooltipText } from "../web/safe.ts";

test("a member tooltip joins only the parts that are present", () => {
  expect(memberTooltipText({ name: "Maya", area: "Hayes Valley" })).toBe("Maya · Hayes Valley");
  expect(memberTooltipText({ name: "Maya" })).toBe("Maya");
  expect(memberTooltipText({ name: "Maya", area: "  ", minor: true })).toBe("Maya · Under 18");
  expect(memberTooltipText({ name: "Maya", trust: "watch" })).toBe("Maya · watch");
  expect(memberTooltipText({ name: "Maya", area: "Mission", minor: true, trust: "hold" }))
    .toBe("Maya · Mission · Under 18 · hold");
  expect(memberTooltipText({ name: "  Maya  ", area: " Mission " })).toBe("Maya · Mission");
});
