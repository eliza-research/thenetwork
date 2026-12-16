import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-radiant-sparkling", () => {
  test("sim-feedback-radiant-sparkling", () => {
    expect(feedbackReading("she was radiant")?.sentiment).toBe("positive"); expect(feedbackReading("sparkling all evening")?.sentiment).toBe("positive"); expect(feedbackReading("isn't radiant")?.sentiment).toBe("negative"); expect(feedbackReading("was not very sparkling")?.sentiment).toBe("negative"); expect(feedbackReading("never radiant")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("radiantly dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
