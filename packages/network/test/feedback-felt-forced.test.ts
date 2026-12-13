import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedback felt forced", () => {
  test("felt forced and stilted are negative feedback", () => {
    expect(feedbackOf("The conversation felt forced").sentiment).toBe("negative");
    expect(feedbackOf("It was pretty stilted").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
