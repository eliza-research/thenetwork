import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-level-headed-open-minded", () => {
  test("sim-feedback-level-headed-open-minded", () => {
    expect(feedbackReading("she was level-headed")?.sentiment).toBe("positive"); expect(feedbackReading("open-minded all evening")?.again).toBe(true); expect(feedbackReading("wasn't level-headed")?.sentiment).toBe("negative"); expect(feedbackReading("not very open-minded")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("level-headedly dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
