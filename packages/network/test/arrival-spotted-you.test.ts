import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("spotted you arrival cue", () => {
  it("reads spotted you like spotted him, I see you and found you", () => {
    expect(parseArrivalText("spotted you")?.state).toBe("met");
    expect(parseArrivalText("spotted him")?.state).toBe("met");
    expect(parseArrivalText("I see you")?.state).toBe("met");
    expect(parseArrivalText("found you")?.state).toBe("met");
  });

  it("keeps non-person and negated spotted forms unread as met", () => {
    expect(parseArrivalText("spotted the sign")).toBeUndefined();
    expect(parseArrivalText("haven't spotted you")?.state).toBe("cannot_find");
  });
});
