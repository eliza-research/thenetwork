import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-querulous-peevish", () => {
  test("sim-feedback-querulous-peevish", () => {
    expect(feedbackReading("he was querulous all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was peevish about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never querulous")?.sentiment).toBe("neutral"); expect(feedbackReading("not peevish")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
