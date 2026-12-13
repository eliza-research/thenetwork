import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival just parked", () => {
  test("parked and counter forms read as arrived", () => {
    expect(parseArrivalText("just parked")).toEqual({ state: "arrived" });
    expect(parseArrivalText("parked outside")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I'm at the counter")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I'm here")).toEqual({ state: "arrived" });
  });
});
