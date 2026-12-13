import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival heading your way", () => {
  test("heading your way and leaving in five are en route", () => {
    expect(parseArrivalText("Heading your way")?.state).toBe("en_route");
    expect(parseArrivalText("Leaving in five")?.state).toBe("en_route");
    expect(parseArrivalText("On my way")?.state).toBe("en_route");
  });
});
