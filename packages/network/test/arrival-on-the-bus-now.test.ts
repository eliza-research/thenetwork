import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-the-bus-now", () => {
  test("arrival-on-the-bus-now", () => {
    expect(parseArrivalText("On the bus now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
