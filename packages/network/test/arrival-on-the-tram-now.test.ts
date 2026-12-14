import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-the-tram-now", () => {
  test("arrival-on-the-tram-now", () => {
    expect(parseArrivalText("On the tram now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
