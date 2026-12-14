import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-jogging-over", () => {
  test("arrival-jogging-over", () => {
    expect(parseArrivalText("Jogging over")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
