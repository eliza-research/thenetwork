import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-the-train-now", () => {
  test("arrival-on-the-train-now", () => {
    expect(parseArrivalText("On the train now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
