import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-warmhearted-kindhearted", () => {
  test("sim-feedback-warmhearted-kindhearted", () => {
    expect(feedbackReading("she was warmhearted")?.sentiment).toBe("positive"); expect(feedbackReading("kindhearted all evening")?.again).toBe(true); expect(feedbackReading("wasn't warmhearted")?.sentiment).toBe("negative"); expect(feedbackReading("not very kindhearted")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("warmheartedly dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
