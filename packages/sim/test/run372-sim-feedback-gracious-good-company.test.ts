import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-gracious-good-company", () => {
  test("sim-feedback-gracious-good-company", () => {
    expect(feedbackReading("she was gracious")?.sentiment).toBe("positive"); expect(feedbackReading("good company all evening")?.sentiment).toBe("positive");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
