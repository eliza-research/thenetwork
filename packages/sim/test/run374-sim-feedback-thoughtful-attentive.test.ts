import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-thoughtful-attentive", () => {
  test("sim-feedback-thoughtful-attentive", () => {
    expect(feedbackReading("she was thoughtful")?.sentiment).toBe("positive"); expect(feedbackReading("attentive all evening")?.sentiment).toBe("positive"); expect(feedbackReading("not thoughtful at all")?.sentiment).toBe("negative"); expect(feedbackReading("wasn’t attentive")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
