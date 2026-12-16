import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-talked-over-one-word-answers", () => {
  test("sim-feedback-talked-over-one-word-answers", () => {
    expect(feedbackReading("he talked over me all evening")?.sentiment).toBe("negative"); expect(feedbackReading("one-word answers all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she checked her phone twice")?.sentiment).toBe("negative"); expect(feedbackReading("never talked over me")?.sentiment).toBe("neutral"); expect(feedbackReading("didn't check his phone")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
