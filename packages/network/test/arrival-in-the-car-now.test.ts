import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-in-the-car-now", () => {
  test("arrival-in-the-car-now", () => {
    expect(parseArrivalText("In the car now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
