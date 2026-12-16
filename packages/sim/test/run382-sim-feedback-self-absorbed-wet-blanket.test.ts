import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-self-absorbed-wet-blanket", () => {
  test("sim-feedback-self-absorbed-wet-blanket", () => {
    expect(feedbackReading("he was self-absorbed all evening")?.sentiment).toBe("negative"); expect(feedbackReading("a wet blanket all evening")?.sentiment).toBe("negative"); expect(feedbackReading("never self-absorbed")?.sentiment).toBe("neutral"); expect(feedbackReading("not a wet blanket")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
