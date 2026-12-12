import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("can't see you arrival cue", () => {
  it("reads can't/cannot see you as cannot_find like can't find you", () => {
    for (const body of ["I can't see you", "cant see you", "cannot see you", "I can't see anyone", "I can't find you", "I don't see you"]) {
      expect(parseArrivalText(body)?.state).toBe("cannot_find");
    }
    expect(parseArrivalText("I see you")?.state).toBe("met");
  });
});
