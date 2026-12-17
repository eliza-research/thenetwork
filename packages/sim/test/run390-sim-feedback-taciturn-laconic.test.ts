import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-taciturn-laconic", () => {
  test("sim-feedback-taciturn-laconic", () => {
    expect(feedbackReading("he was taciturn all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was laconic about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never taciturn")?.sentiment).toBe("neutral"); expect(feedbackReading("not laconic")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
