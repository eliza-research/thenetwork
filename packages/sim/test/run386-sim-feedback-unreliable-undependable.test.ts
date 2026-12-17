import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-unreliable-undependable", () => {
  test("sim-feedback-unreliable-undependable", () => {
    expect(feedbackReading("he was unreliable all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was undependable about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never unreliable")?.sentiment).toBe("neutral"); expect(feedbackReading("not undependable")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
