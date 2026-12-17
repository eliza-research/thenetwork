import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-testy-tetchy", () => {
  test("sim-feedback-testy-tetchy", () => {
    expect(feedbackReading("he was testy all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was tetchy about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never testy")?.sentiment).toBe("neutral"); expect(feedbackReading("not tetchy")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
