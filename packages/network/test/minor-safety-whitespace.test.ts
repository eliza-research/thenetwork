import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("minor/safety/vouch copy whitespace", () => {
  it("blank birthday/topic/ideas/name fall back instead of printing empty slots", () => {
    expect(copy.birthdayWhich("  ", "June 5")).toBe("Just to check: what's your birthday? Reply with the month as a word, like June 5.");
    expect(copy.minorConcierge(" ", "  ")).toBe("For that, I can suggest some public places and events. Happy to suggest more anytime.");
    expect(copy.checkInSafetyAsk("  ")).toContain("report them to the safety team, block them, or neither?");
    expect(copy.inviteVouchQuestion(" ")).toContain("how well have you known them?");
  });
  it("controls: real values are unchanged", () => {
    expect(copy.birthdayWhich("June 5", "5 June")).toContain("is your birthday June 5 or 5 June?");
    expect(copy.minorConcierge("chess", "the library club meets Saturdays")).toContain("For chess, the library club meets Saturdays.");
    expect(copy.checkInSafetyAsk("Maya")).toContain("report Maya to the safety team, block Maya,");
  });
});
