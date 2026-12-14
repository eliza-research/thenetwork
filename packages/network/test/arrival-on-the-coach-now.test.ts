import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-the-coach-now", () => {
  test("arrival-on-the-coach-now", () => {
    expect(parseArrivalText("On the coach now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
