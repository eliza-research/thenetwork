import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-cycling-over-now", () => {
  test("arrival-cycling-over-now", () => {
    expect(parseArrivalText("Cycling over now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
