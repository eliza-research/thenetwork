import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-courteous-pleasant", () => {
  test("sim-feedback-courteous-pleasant", () => {
    expect(feedbackReading("she was courteous")?.sentiment).toBe("positive"); expect(feedbackReading("pleasant all evening")?.again).toBe(true); expect(feedbackReading("wasn't courteous")?.sentiment).toBe("negative"); expect(feedbackReading("not very pleasant")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("courteously dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
