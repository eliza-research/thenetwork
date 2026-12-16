import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-stilted-frosty", () => {
  test("sim-feedback-stilted-frosty", () => {
    expect(feedbackReading("it felt stilted")?.sentiment).toBe("negative"); expect(feedbackReading("frosty and meh")?.sentiment).toBe("negative");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
