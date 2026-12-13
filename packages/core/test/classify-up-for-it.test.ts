import { describe, expect, test } from "vitest";
import { classifyYesNo } from "../src/replies.ts";

describe("classifyYesNo up-for-it answers", () => {
  test("reads a first-person up-for-it as yes, like i'm down", () => {
    expect(classifyYesNo("I'm up for it")).toBe("yes");
    expect(classifyYesNo("I am up for that")).toBe("yes");
    expect(classifyYesNo("I'm so up for this")).toBe("yes");
    expect(classifyYesNo("I'm down")).toBe("yes");
  });

  test("a negated or non-answer up-for is not a yes", () => {
    expect(classifyYesNo("I'm not up for it")).toBe("no");
    expect(classifyYesNo("I'm up for a promotion")).not.toBe("yes");
  });
});
