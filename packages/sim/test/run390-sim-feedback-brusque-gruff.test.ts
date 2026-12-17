import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-brusque-gruff", () => {
  test("sim-feedback-brusque-gruff", () => {
    expect(feedbackReading("he was brusque all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was gruff about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never brusque")?.sentiment).toBe("neutral"); expect(feedbackReading("not gruff")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
