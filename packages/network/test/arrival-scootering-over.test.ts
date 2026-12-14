import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-scootering-over", () => {
  test("arrival-scootering-over", () => {
    expect(parseArrivalText("Scootering over")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
