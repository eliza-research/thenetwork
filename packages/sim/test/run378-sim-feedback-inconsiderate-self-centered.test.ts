import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-inconsiderate-self-centered", () => {
  test("sim-feedback-inconsiderate-self-centered", () => {
    expect(feedbackReading("he was inconsiderate")?.sentiment).toBe("negative"); expect(feedbackReading("self-centered all evening")?.sentiment).toBe("negative"); expect(feedbackReading("self centred all evening")?.sentiment).toBe("negative"); expect(feedbackReading("not inconsiderate at all")?.sentiment).toBe("neutral"); expect(feedbackReading("never self-centered")?.sentiment).toBe("neutral"); expect(feedbackReading("wasn't inconsiderate")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
