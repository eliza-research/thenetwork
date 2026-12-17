import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-aloof-sullen", () => {
  test("sim-feedback-aloof-sullen", () => {
    expect(feedbackReading("he was aloof all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was sullen about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never aloof")?.sentiment).toBe("neutral"); expect(feedbackReading("not sullen")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
