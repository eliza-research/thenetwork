import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-arrogant-flaky", () => {
  test("sim-feedback-arrogant-flaky", () => {
    expect(feedbackReading("he was arrogant all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was flaky about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never arrogant")?.sentiment).toBe("neutral"); expect(feedbackReading("not flaky")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("they weren't arrogant")?.sentiment).toBe("neutral"); expect(feedbackReading("not at all flaky")?.sentiment).toBe("neutral"); expect(feedbackReading("aren't arrogant")?.sentiment).toBe("neutral");
  });
});
