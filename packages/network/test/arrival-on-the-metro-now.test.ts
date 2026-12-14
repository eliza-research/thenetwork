import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-the-metro-now", () => {
  test("arrival-on-the-metro-now", () => {
    expect(parseArrivalText("On the metro now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
