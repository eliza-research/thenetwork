import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-coming-downstairs", () => {
  test("arrival-coming-downstairs", () => {
    expect(parseArrivalText("Coming downstairs")?.state).toBe("en_route");
    expect(parseArrivalText("Heading over")?.state).toBe("en_route");
  });
});
