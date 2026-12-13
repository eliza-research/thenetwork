import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival parking now", () => {
  test("arrival parking now", () => {
    expect(parseArrivalText("Parking now")?.state).toBe("en_route");
    expect(parseArrivalText("Circling for parking")?.state).toBe("en_route");
    expect(parseArrivalText("On my way")?.state).toBe("en_route");
  });
});
