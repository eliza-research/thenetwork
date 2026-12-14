import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-cycling-over", () => {
  test("arrival-cycling-over", () => {
    expect(parseArrivalText("Cycling over")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
