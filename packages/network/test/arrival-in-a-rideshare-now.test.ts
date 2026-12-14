import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-in-a-rideshare-now", () => {
  test("arrival-in-a-rideshare-now", () => {
    expect(parseArrivalText("In a rideshare now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
