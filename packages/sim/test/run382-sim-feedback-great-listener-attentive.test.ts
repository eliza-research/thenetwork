import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-great-listener-attentive", () => {
  test("sim-feedback-great-listener-attentive", () => {
    expect(feedbackReading("she was attentive")?.sentiment).toBe("positive"); expect(feedbackReading("a great listener all evening")?.again).toBe(true); expect(feedbackReading("wasn't a great listener")?.sentiment).toBe("negative"); expect(feedbackReading("not very attentive")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("attentively dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
