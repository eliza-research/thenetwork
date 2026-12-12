import { describe, expect, it } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("negated positive feedback cues", () => {
  it("reads never/no positive cues as negative, not positive", () => {
    expect(feedbackOf("never enjoyed it").sentiment).toBe("negative");
    expect(feedbackOf("never had fun").sentiment).toBe("negative");
    expect(feedbackOf("we never clicked").sentiment).toBe("negative");
    expect(feedbackOf("no good vibes").sentiment).toBe("negative");
    expect(feedbackOf("really enjoyed it").sentiment).toBe("positive");
    expect(feedbackOf("never had so much fun").sentiment).toBe("positive");
  });
});
