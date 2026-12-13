import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("feedback/crew/plan-event whitespace", () => {
  it("blank others/activity/title/when/area fall back or are omitted", () => {
    expect(copy.feedbackAsk("  ")).toContain("How did it go with them —");
    expect(copy.secondEncounter(" ")).toContain("You and someone else both said");
    expect(copy.planFeedbackAsk("  ")).toContain("How was the plan,");
    expect(copy.planEvent(" ", "  ", " ")).toContain("but another plan is on soon. Worth a look");
    expect(copy.crewOffer(" ")).toContain("you'd do that again.");
    expect(copy.crewFormed("  ")).toContain("Your weekly meetup crew is on.");
  });
  it("controls: real values are unchanged", () => {
    expect(copy.feedbackAsk("Maya")).toContain("How did it go with Maya —");
    expect(copy.planEvent("Chess Night", "Friday", "SoHo")).toContain("but Chess Night is on Friday near SoHo.");
    expect(copy.crewFormed("chess")).toContain("Your weekly chess crew is on.");
  });
});
