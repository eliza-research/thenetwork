import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("arrival/reschedule copy whitespace", () => {
  it("blank summary/proposed/ref/venue are omitted or fall back", () => {
    expect(copy.arrivalRelayed("   ")).toBe("Got it — I've passed that along.");
    expect(copy.arrivalPreBriefNoted(" ")).toContain("Got it — noted. I'll keep everyone posted");
    expect(copy.rescheduleRequested("  ")).toContain("moving to the new time (local time).");
    expect(copy.rescheduleOffer("Thu 7pm", "Fri 7pm", "  ")).toContain("just reply yes or no.");
    expect(copy.rescheduleOffer("Thu 7pm", "Fri 7pm", "  ")).not.toContain("RESCHEDULE YES");
    expect(copy.rescheduleUpdated("Fri 7pm", undefined, "  ")).toContain("at the same place.");
  });
  it("controls: real values are unchanged", () => {
    expect(copy.arrivalRelayed("running 5 late")).toContain("updated them (running 5 late).");
    expect(copy.rescheduleRequested("Fri 7pm")).toContain("moving to Fri 7pm (local time).");
    expect(copy.rescheduleOffer("Thu 7pm", "Fri 7pm", "ABC123")).toContain("Reply RESCHEDULE YES ABC123 / RESCHEDULE NO ABC123");
    expect(copy.rescheduleUpdated("Fri 7pm", undefined, "Blue Bottle")).toContain("at Blue Bottle.");
  });
});
