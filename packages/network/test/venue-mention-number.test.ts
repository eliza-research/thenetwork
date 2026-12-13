import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";
describe("venueFeedbackOf mention number", () => {
  test("trailing venue number is kept", () => {
    expect(venueFeedbackOf("we went to Studio 54 last night").mentionedVenue).toBe("Studio 54");
    expect(venueFeedbackOf("we went to Blue Bottle").mentionedVenue).toBe("Blue Bottle");
  });
});
