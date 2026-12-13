import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf lovely/wonderful/fantastic time", () => {
  test("lovely, wonderful and fantastic times read positive like a good time", () => {
    expect(feedbackOf("had a good time").sentiment).toBe("positive");
    expect(feedbackOf("had a lovely time").sentiment).toBe("positive");
    expect(feedbackOf("we had a wonderful time").sentiment).toBe("positive");
    expect(feedbackOf("had a fantastic time").sentiment).toBe("positive");
  });
  test("a bad time stays non-positive", () => {
    expect(feedbackOf("had a bad time").sentiment).not.toBe("positive");
    expect(feedbackOf("it was fine").sentiment).toBe("neutral");
  });
});
