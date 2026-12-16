import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-talked-over-one-word-answers", () => {
  test("sim-feedback-talked-over-one-word-answers", () => {
    expect(feedbackReading("he talked over me all evening")?.sentiment).toBe("negative"); expect(feedbackReading("one-word answers all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she checked her phone twice")?.sentiment).toBe("negative"); expect(feedbackReading("never talked over me")?.sentiment).toBe("neutral"); expect(feedbackReading("didn't check his phone")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("no one-word answers at all")?.sentiment).toBe("neutral");
    expect(feedbackReading("never gave one-word answers")?.sentiment).toBe("neutral");
    expect(feedbackReading("didn't give one-word answers")?.sentiment).toBe("neutral");
    expect(feedbackReading("she hasn't checked her phone")?.sentiment).toBe("neutral");
    expect(feedbackReading("he never once talked over me")?.sentiment).toBe("neutral");
  });
});
