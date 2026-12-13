import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("reminder/check-in/confirm whitespace", () => {
  it("blank when/venue fall back instead of printing empty slots", () => {
    expect(copy.reminder("  ", " ")).toContain("Reminder: your meetup at the spot.");
    expect(copy.dayOfCheckIn(" ", "  ")).toContain("Still good for your meetup at the spot?");
    expect(copy.confirmBeforeCommit(" ", "  ")).toContain("able to make it at the spot?");
  });
  it("controls: real values are unchanged", () => {
    expect(copy.reminder("Thursday 7pm", "Blue Bottle")).toContain("Reminder: Thursday 7pm at Blue Bottle.");
    expect(copy.dayOfCheckIn("Thursday 7pm", "Blue Bottle")).toContain("Still good for Thursday 7pm at Blue Bottle?");
    expect(copy.confirmBeforeCommit("Thursday 7pm", "Blue Bottle")).toContain("make Thursday 7pm at Blue Bottle?");
  });
});
