import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival getting car", () => {
  test("getting/hopping in the car is en route", () => {
    expect(parseArrivalText("Getting in the car now")?.state).toBe("en_route");
    expect(parseArrivalText("Hopping in the car")?.state).toBe("en_route");
    expect(parseArrivalText("On my way")?.state).toBe("en_route");
  });
});
