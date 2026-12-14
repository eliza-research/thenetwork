import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-feedback-counted", () => {
  test("cap-view-feedback-counted", () => {
    const e = { id: "1", member: "m", t: 1, category: "feedback", sign: 1, amount: 0.5, base: 0.5, multiplier: 1, provenance: { eventId: "e1", eventType: "feedback_given", counterparts: [], confirmedBy: [], outcome: "gave feedback" } } as never; expect(whatYouBuilt([e])).toContain("feedback");
    expect(whatYouBuilt([])).toContain("Nothing here yet");
  });
});
