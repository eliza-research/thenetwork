import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("driving over en-route cue", () => {
  it("reads driving over/there as en_route like walking", () => {
    for (const body of ["driving over", "driving there", "walking over", "heading over"]) {
      expect(parseArrivalText(body)?.state).toBe("en_route");
    }
  });
});
