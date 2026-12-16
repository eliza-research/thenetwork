import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-dismissive-condescending", () => {
  test("sim-feedback-dismissive-condescending", () => {
    expect(feedbackReading("he was dismissive")?.sentiment).toBe("negative"); expect(feedbackReading("condescending all evening")?.sentiment).toBe("negative");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
