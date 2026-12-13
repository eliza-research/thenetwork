import { describe, expect, it } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venueFeedbackOf digit-named venues", () => {
  it("reads a trailing or leading number as part of the venue name", () => {
    expect(venueFeedbackOf("We went to Bar 54 last night").mentionedVenue).toBe("Bar 54");
    expect(venueFeedbackOf("We met at Studio 9").mentionedVenue).toBe("Studio 9");
    expect(venueFeedbackOf("We went to 54 Below").mentionedVenue).toBe("54 Below");
  });
  it("controls: a bare time is not a venue and plain names are unchanged", () => {
    expect(venueFeedbackOf("We met at 7").mentionedVenue).toBeUndefined();
    expect(venueFeedbackOf("We went to Blue Bottle Coffee").mentionedVenue).toBe("Blue Bottle Coffee");
  });
});
