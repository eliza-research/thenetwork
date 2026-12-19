import { describe, expect, it } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("wonderful time feedback", () => {
  it("reads a wonderful time as positive, like a good time", () => {
    expect(feedbackOf("I had a good time").sentiment).toBe("positive");
    expect(feedbackOf("it was wonderful").sentiment).toBe("positive");
    expect(feedbackOf("I had a wonderful time").sentiment).toBe("positive");
    expect(feedbackOf("we had a wonderful time").sentiment).toBe("positive");
  });

  it("does not read a terrible or plain time as positive", () => {
    expect(feedbackOf("I had a terrible time").sentiment).toBe("negative");
    expect(feedbackOf("I had a time").sentiment).toBe("neutral");
  });
});
