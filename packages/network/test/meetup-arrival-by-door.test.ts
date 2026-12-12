import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText by-the-door and at-the-table forms", () => {
  test("a first-person position at the venue reads as arrived", () => {
    expect(parseArrivalText("I'm by the door")).toEqual({ state: "arrived" });
    expect(parseArrivalText("im by the entrance")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I am at the table")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I'm here")).toEqual({ state: "arrived" });
  });

  test("a negated position does not read as arrived", () => {
    expect(parseArrivalText("I'm not by the door yet")).toBeUndefined();
  });
});
