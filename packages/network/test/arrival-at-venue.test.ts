import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival at the venue", () => {
  test("at-the-place forms read as arrived", () => {
    expect(parseArrivalText("I'm at the cafe")).toEqual({ state: "arrived" });
    expect(parseArrivalText("we're at the venue")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I'm at the bar")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I'm not at the cafe yet")).toBeUndefined();
  });
});
