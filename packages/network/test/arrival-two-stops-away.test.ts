import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-two-stops-away", () => {
  test("arrival-two-stops-away", () => {
    expect(parseArrivalText("Two stops away")?.state).toBe("en_route");
    expect(parseArrivalText("On my way")?.state).toBe("en_route");
  });
});
