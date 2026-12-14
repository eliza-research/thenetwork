import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText nearly there", () => {
  test("the nearly and here forms read en route like almost there", () => {
    expect(parseArrivalText("almost there")).toEqual({ state: "en_route" });
    expect(parseArrivalText("nearly there")).toEqual({ state: "en_route" });
    expect(parseArrivalText("almost here")).toEqual({ state: "en_route" });
    expect(parseArrivalText("nearly here, see you in a sec")).toEqual({ state: "en_route" });
  });

  test("a negated or questioned nearly-there is not an en-route cue", () => {
    expect(parseArrivalText("not nearly there yet")).toBeUndefined();
    expect(parseArrivalText("nearly there?")).toBeUndefined();
  });
});
