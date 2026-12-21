import { describe, expect, test } from "vitest";
import { pageLeftTracker } from "../src/useLanding.ts";

describe("pageLeftTracker", () => {
  test("hidden and then visible again before the wait ends is not leaving", () => {
    const tracker = pageLeftTracker();
    tracker.visibility("hidden");
    expect(tracker.pageLeft).toBe(true);
    tracker.visibility("visible");
    expect(tracker.pageLeft).toBe(false);
  });
  test("still hidden at the end of the wait is leaving", () => {
    const tracker = pageLeftTracker();
    tracker.visibility("hidden");
    expect(tracker.pageLeft).toBe(true);
  });
  test("a pagehide stays leaving even if the page becomes visible again", () => {
    const tracker = pageLeftTracker();
    tracker.leave();
    tracker.visibility("visible");
    expect(tracker.pageLeft).toBe(true);
  });
});
