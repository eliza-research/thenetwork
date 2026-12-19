import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText standing room only", () => {
  test("standing room only reads as venue_full like packed", () => {
    expect(parseArrivalText("the place is packed")).toEqual({ state: "venue_full" });
    expect(parseArrivalText("it's standing room only")).toEqual({ state: "venue_full" });
    expect(parseArrivalText("standing room only here")).toEqual({ state: "venue_full" });
  });

  test("a negated standing room report is not venue_full", () => {
    expect(parseArrivalText("it's not standing room only")?.state).not.toBe("venue_full");
  });
});
