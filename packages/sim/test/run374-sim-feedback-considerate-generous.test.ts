import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-considerate-generous", () => {
  test("sim-feedback-considerate-generous", () => {
    expect(feedbackReading("he was considerate")?.sentiment).toBe("positive"); expect(feedbackReading("generous with her time")?.sentiment).toBe("positive"); expect(feedbackReading("not considerate at all")?.sentiment).toBe("negative"); expect(feedbackReading("wasn’t generous")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("isn’t considerate")?.sentiment).toBe("negative");
    expect(feedbackReading("was not generous")?.sentiment).toBe("negative");
    expect(feedbackReading("is not very considerate")?.sentiment).toBe("negative");
  });
});
