import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";
describe("feedbackOf dull/drag/fan", () => {
  test("dull, drag and not-a-fan feedback is negative", () => {
    expect(feedbackOf("it was dull").sentiment).toBe("negative");
    expect(feedbackOf("the conversation was a drag").sentiment).toBe("negative");
    expect(feedbackOf("i wasn't a fan").sentiment).toBe("negative");
    expect(feedbackOf("it was great").sentiment).toBe("positive");
  });
});
