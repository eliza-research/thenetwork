import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("net-arrival-venue-jammed", () => {
  test("net-arrival-venue-jammed", () => {
    expect(parseArrivalText("the place is jammed")?.state).toBe("venue_full");
  });
});
