import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedback conversation dry", () => {
  test("dry conversation and interview-like replies are negative feedback", () => {
    expect(feedbackOf("The conversation was dry").sentiment).toBe("negative");
    expect(feedbackOf("It felt like an interview").sentiment).toBe("negative");
    expect(feedbackOf("One-word answers the whole time").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
