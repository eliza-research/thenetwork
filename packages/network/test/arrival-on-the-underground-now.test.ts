import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-the-underground-now", () => {
  test("arrival-on-the-underground-now", () => {
    expect(parseArrivalText("On the underground now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
