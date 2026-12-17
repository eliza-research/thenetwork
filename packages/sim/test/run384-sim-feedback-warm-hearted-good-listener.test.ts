import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-warm-hearted-good-listener", () => {
  test("sim-feedback-warm-hearted-good-listener", () => {
    expect(feedbackReading("she was warm-hearted")?.sentiment).toBe("positive"); expect(feedbackReading("a good listener all evening")?.again).toBe(true); expect(feedbackReading("wasn't a good listener")?.sentiment).toBe("negative"); expect(feedbackReading("not very warm-hearted")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("warm-heartedly dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("isn't a very good listener")?.sentiment).toBe("negative"); expect(feedbackReading("not such a good listener")?.sentiment).toBe("negative"); expect(feedbackReading("not a very warm-hearted person")?.sentiment).toBe("negative");
  });
});
