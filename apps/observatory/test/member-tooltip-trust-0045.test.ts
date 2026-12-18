import { describe, expect, test } from "vitest";
import { memberTooltipText } from "../web/safe.ts";

describe("memberTooltipText", () => {
  test("a padded or mixed-case trust marker still shows", () => {
    expect(memberTooltipText({ name: "Ana", area: "Mission", trust: " Hold " })).toBe("Ana · Mission · hold");
    expect(memberTooltipText({ name: "Ana", area: "Mission", trust: "WATCH" })).toBe("Ana · Mission · watch");
  });

  test("a blank area leaves no dangling separator", () => {
    expect(memberTooltipText({ name: "Ana", area: "  " })).toBe("Ana");
    expect(memberTooltipText({ name: "Ana" })).toBe("Ana");
    expect(memberTooltipText({ name: "Ana", area: " Mission ", minor: true })).toBe("Ana · Mission · Under 18");
  });
});
