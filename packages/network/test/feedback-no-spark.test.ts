import { describe, expect, it } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf no spark", () => {
  it("reads no spark as negative feedback, like no chemistry", () => {
    expect(feedbackOf("there was no spark").sentiment).toBe("negative");
    expect(feedbackOf("there was no spark between us").sentiment).toBe("negative");
    expect(feedbackOf("there was no chemistry").sentiment).toBe("negative");
  });
  it("keeps a real spark and a good time not negative", () => {
    expect(feedbackOf("there was a real spark").sentiment).not.toBe("negative");
    expect(feedbackOf("I had a good time").sentiment).toBe("positive");
  });
});
