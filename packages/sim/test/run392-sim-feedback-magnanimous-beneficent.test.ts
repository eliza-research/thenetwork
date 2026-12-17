import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-magnanimous-beneficent", () => {
  test("sim-feedback-magnanimous-beneficent", () => {
    expect(feedbackReading("she was magnanimous")?.sentiment).toBe("positive"); expect(feedbackReading("beneficent all evening")?.again).toBe(true); expect(feedbackReading("wasn't magnanimous")?.sentiment).toBe("negative"); expect(feedbackReading("not very beneficent")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("magnanimously dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
