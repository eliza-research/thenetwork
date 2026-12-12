import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("I'm with you arrival cue", () => {
  it("reads I'm with you as met, like I'm with her and I found you", () => {
    expect(parseArrivalText("I'm with you")?.state).toBe("met");
    expect(parseArrivalText("I'm with her")?.state).toBe("met");
    expect(parseArrivalText("I found you")?.state).toBe("met");
    expect(parseArrivalText("I see you")?.state).toBe("met");
  });

  it("keeps non-person with forms unread as met", () => {
    expect(parseArrivalText("I'm with a friend")).toBeUndefined();
  });
});
