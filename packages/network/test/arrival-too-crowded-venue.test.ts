import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText too-crowded venue", () => {
  test("a degree-crowded report reads like packed", () => {
    expect(parseArrivalText("the place is packed")).toEqual({ state: "venue_full" });
    expect(parseArrivalText("the place is too crowded")).toEqual({ state: "venue_full" });
    expect(parseArrivalText("it's way too crowded")).toEqual({ state: "venue_full" });
    expect(parseArrivalText("the bar is really crowded")).toEqual({ state: "venue_full" });
  });

  test("plain or negated crowded stays below the full threshold", () => {
    expect(parseArrivalText("the place is crowded")).toBeUndefined();
    expect(parseArrivalText("the place is not too crowded")).toBeUndefined();
  });
});
