import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-standoffish-uninterested", () => {
  test("sim-feedback-standoffish-uninterested", () => {
    expect(feedbackReading("he was standoffish")?.sentiment).toBe("negative"); expect(feedbackReading("uninterested all evening")?.sentiment).toBe("negative"); expect(feedbackReading("disengaged from the start")?.sentiment).toBe("negative");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("not standoffish at all")?.sentiment).toBe("neutral");
    expect(feedbackReading("not uninterested")?.sentiment).toBe("neutral");
    expect(feedbackReading("wasn’t disengaged")?.sentiment).toBe("neutral");
  });
});
