import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-charming-delightful", () => {
  test("sim-feedback-charming-delightful", () => {
    expect(feedbackReading("she was charming")?.sentiment).toBe("positive"); expect(feedbackReading("delightful company")?.sentiment).toBe("positive");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
