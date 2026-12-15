import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("net-venue-standing-room-only", () => {
  test("net-venue-standing-room-only", () => {
    expect(parseArrivalText("it is standing room only")?.state).toBe("venue_full");
  });
});
