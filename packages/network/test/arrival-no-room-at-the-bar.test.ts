import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-no-room-at-the-bar", () => {
  test("arrival-no-room-at-the-bar", () => {
    expect(parseArrivalText("No room at the bar")?.state).toBe("venue_full");
    expect(parseArrivalText("No tables left")?.state).toBe("venue_full");
  });
});
