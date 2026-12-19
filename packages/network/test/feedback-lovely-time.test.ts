import { describe, expect, it } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf lovely time", () => {
  it("reads a lovely time or evening as positive, like a good time", () => {
    expect(feedbackOf("I had a lovely time").sentiment).toBe("positive");
    expect(feedbackOf("we had a lovely evening").sentiment).toBe("positive");
    expect(feedbackOf("I had a good time").sentiment).toBe("positive");
  });
  it("does not read a negated or staff-only lovely as positive", () => {
    expect(feedbackOf("I didn't have a lovely time").sentiment).not.toBe("positive");
    expect(feedbackOf("The staff were lovely, date was awful").sentiment).toBe("negative");
  });
});
