import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival heading out", () => {
  test("heading out and be there soon are en route", () => {
    expect(parseArrivalText("Heading out now")?.state).toBe("en_route");
    expect(parseArrivalText("Be there soon")?.state).toBe("en_route");
    expect(parseArrivalText("On my way")?.state).toBe("en_route");
  });
});
