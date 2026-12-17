import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-personable-approachable", () => {
  test("sim-feedback-personable-approachable", () => {
    expect(feedbackReading("she was personable")?.sentiment).toBe("positive"); expect(feedbackReading("approachable all evening")?.again).toBe(true); expect(feedbackReading("wasn't personable")?.sentiment).toBe("negative"); expect(feedbackReading("not very approachable")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("personablely dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
