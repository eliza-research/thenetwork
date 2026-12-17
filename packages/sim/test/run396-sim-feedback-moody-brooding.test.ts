import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-moody-brooding", () => {
  test("sim-feedback-moody-brooding", () => {
    expect(feedbackReading("he was moody all evening")?.sentiment).toBe("negative"); expect(feedbackReading("she was brooding about the plan")?.sentiment).toBe("negative"); expect(feedbackReading("never moody")?.sentiment).toBe("neutral"); expect(feedbackReading("not brooding")?.sentiment).toBe("neutral");
    expect(feedbackReading("that was terrible")?.sentiment).toBe("negative"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
