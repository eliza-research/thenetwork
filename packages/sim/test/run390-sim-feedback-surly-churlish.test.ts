import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-surly-churlish", () => {
  test("sim-feedback-surly-churlish", () => {
    expect(feedbackReading("he was surly all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was churlish about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never surly")?.sentiment).toBe("neutral"); expect(feedbackReading("not churlish")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
