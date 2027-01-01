import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("reschedule copy timezone label whitespace", () => {
  it("a whitespace-only label falls back to local time", () => {
    expect(copy.rescheduleRequested("Thu 7pm", "   ")).toContain("(local time)");
    expect(copy.rescheduleUpdated("Thu 7pm", " ")).toContain("(local time)");
  });
  it("a padded label is trimmed and a real label is unchanged", () => {
    expect(copy.rescheduleRequested("Thu 7pm", "  Pacific time ")).toContain("(Pacific time)");
    expect(copy.rescheduleRequested("Thu 7pm", "Pacific time")).toContain("(Pacific time)");
  });
});
