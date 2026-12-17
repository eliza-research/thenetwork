import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-winsome-mirthful", () => {
  test("sim-feedback-winsome-mirthful", () => {
    expect(feedbackReading("she was winsome")?.sentiment).toBe("positive"); expect(feedbackReading("mirthful all evening")?.again).toBe(true); expect(feedbackReading("wasn't winsome")?.sentiment).toBe("negative"); expect(feedbackReading("not very mirthful")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("winsomely dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("couldn’t make it")).toBeUndefined();
    expect(feedbackReading("didn’t make it")).toBeUndefined();
    expect(feedbackReading("can’t make it")).toBeUndefined();
    expect(feedbackReading("she was winsome")?.again).toBe(false);
  });
});
