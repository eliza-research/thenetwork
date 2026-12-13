import { describe, expect, it } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("STANDING_COPY blank summaries", () => {
  it("blank summaries are dropped and an empty list reads as your search", () => {
    expect(STANDING_COPY.closed([])).toContain("Closed: “your search”. Reply UNDO within 24 hours to keep it.");
    expect(STANDING_COPY.closed(["  ", "Chess"])).toContain("Closed: “Chess”. Reply UNDO within 24 hours to keep it.");
    expect(STANDING_COPY.askFirst([])).toContain("“your search” is paused:");
    expect(STANDING_COPY.resumed([" "])).toBe("Back on: “your search”.");
    expect(STANDING_COPY.already("  ", "paused")).toContain("“your search” is already paused.");
    expect(STANDING_COPY.postingNoPause(" ")).toContain('Say “close my job post”');
  });
  it("controls: real summaries are unchanged", () => {
    expect(STANDING_COPY.closed(["Chess", "Running"])).toContain("Closed: “Chess”, “Running”. Reply UNDO within 24 hours to keep them.");
    expect(STANDING_COPY.resumed(["Chess"])).toBe("Back on: “Chess”.");
  });
});
