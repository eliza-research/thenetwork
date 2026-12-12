import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("cannot spot you arrival cue", () => {
  it("reads cannot spot like cannot find and can't spot", () => {
    expect(parseArrivalText("cannot spot you")?.state).toBe("cannot_find");
    expect(parseArrivalText("cannot spot the group")?.state).toBe("cannot_find");
    expect(parseArrivalText("cannot find you")?.state).toBe("cannot_find");
    expect(parseArrivalText("can't spot you")?.state).toBe("cannot_find");
  });
});
