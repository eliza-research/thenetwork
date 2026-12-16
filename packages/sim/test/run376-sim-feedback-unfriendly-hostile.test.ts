import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-unfriendly-hostile", () => {
  test("sim-feedback-unfriendly-hostile", () => {
    expect(feedbackReading("he was unfriendly")?.sentiment).toBe("negative"); expect(feedbackReading("hostile from the start")?.sentiment).toBe("negative"); expect(feedbackReading("not unfriendly at all")?.sentiment).toBe("neutral"); expect(feedbackReading("wasn't hostile")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("never hostile")?.sentiment).toBe("neutral"); expect(feedbackReading("not at all unfriendly")?.sentiment).toBe("neutral"); expect(feedbackReading("not really hostile")?.sentiment).toBe("neutral");
  });
});
