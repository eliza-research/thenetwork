import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-warm-welcoming", () => {
  test("sim-feedback-warm-welcoming", () => {
    expect(feedbackReading("she was warm")?.sentiment).toBe("positive"); expect(feedbackReading("welcoming all evening")?.sentiment).toBe("positive"); expect(feedbackReading("isn't warm")?.sentiment).toBe("negative"); expect(feedbackReading("was not very welcoming")?.sentiment).toBe("negative"); expect(feedbackReading("is not warm")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("she was unwelcoming")?.sentiment).toBe("negative"); expect(feedbackReading("lukewarm at best")?.sentiment).toBe("neutral");
  });
});
