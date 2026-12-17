import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-boorish-uncouth", () => {
  test("sim-feedback-boorish-uncouth", () => {
    expect(feedbackReading("he was boorish all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was uncouth about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never boorish")?.sentiment).toBe("neutral"); expect(feedbackReading("not uncouth")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
