import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("request copy whitespace", () => {
  it("blank why/want/when/times fall back instead of printing empty slots", () => {
    expect(copy.requestConfirm("  ", " ")).toContain("and they seem like a good fit. Want me to check if they're up for it soon?");
    expect(copy.requestConfirm("you both climb", "Friday", "  ")).toContain("up for it Friday?");
    expect(copy.requestTimes(" ", "  ")).toContain("they seem like a good fit. Which works for you: sometime soon?");
    expect(copy.probeForRequest(" ", "  ")).toContain("Someone nearby wants to meet up, soon.");
    expect(copy.timesRetry("   ")).toBe("No problem. Would one of these work instead: another time?");
  });
  it("controls: real values are unchanged", () => {
    expect(copy.requestConfirm("you both climb", "Friday")).toContain("and you both climb. Want me to check if they're up for it Friday?");
    expect(copy.requestTimes("you both climb", "Fri 7pm or Sat 11am")).toContain("Which works for you: Fri 7pm or Sat 11am?");
    expect(copy.probeForRequest("play chess", "Thursday")).toContain("wants to play chess, Thursday.");
    expect(copy.timesRetry("Saturday 11am", 1)).toBe("No problem. Would Saturday 11am work instead?");
  });
});
