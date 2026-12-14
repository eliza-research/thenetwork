import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-my-bike-now", () => {
  test("arrival-on-my-bike-now", () => {
    expect(parseArrivalText("On my bike now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
