import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedback checking phone", () => {
  test("kept checking their phone is negative", () => {
    expect(feedbackOf("They kept checking their phone").sentiment).toBe("negative");
    expect(feedbackOf("On their phone the whole time").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
