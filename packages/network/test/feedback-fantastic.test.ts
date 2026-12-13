import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf fantastic and wonderful sentiment", () => {
  test("reads fantastic, wonderful, and brilliant feedback as positive", () => {
    expect(feedbackOf("It was fantastic").sentiment).toBe("positive");
    expect(feedbackOf("It was wonderful").sentiment).toBe("positive");
    expect(feedbackOf("She was brilliant").sentiment).toBe("positive");
    expect(feedbackOf("It was amazing").sentiment).toBe("positive");
  });

  test("a negated fantastic reads as negative, like a negated amazing", () => {
    expect(feedbackOf("It was not fantastic").sentiment).toBe("negative");
    expect(feedbackOf("It wasn't wonderful").sentiment).toBe("negative");
    expect(feedbackOf("It was not amazing").sentiment).toBe("negative");
  });

  test("plain fine feedback stays neutral", () => {
    expect(feedbackOf("It was fine").sentiment).toBe("neutral");
  });
});
