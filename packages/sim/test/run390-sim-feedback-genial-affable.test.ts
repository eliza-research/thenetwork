import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-genial-affable", () => {
  test("sim-feedback-genial-affable", () => {
    expect(feedbackReading("she was genial")?.sentiment).toBe("positive"); expect(feedbackReading("affable all evening")?.again).toBe(true); expect(feedbackReading("wasn't genial")?.sentiment).toBe("negative"); expect(feedbackReading("not very affable")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("genially dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
