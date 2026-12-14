import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-scooting-over", () => {
  test("arrival-scooting-over", () => {
    expect(parseArrivalText("Scooting over")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
