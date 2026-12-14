import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-the-subway-now", () => {
  test("arrival-on-the-subway-now", () => {
    expect(parseArrivalText("On the subway now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
