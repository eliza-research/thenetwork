import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-ebullient-jovial", () => {
  test("sim-feedback-ebullient-jovial", () => {
    expect(feedbackReading("she was ebullient")?.sentiment).toBe("positive"); expect(feedbackReading("jovial all evening")?.again).toBe(true); expect(feedbackReading("wasn't ebullient")?.sentiment).toBe("negative"); expect(feedbackReading("not very jovial")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("ebulliently dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
