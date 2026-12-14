import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-finding-parking", () => {
  test("arrival-finding-parking", () => {
    expect(parseArrivalText("Finding parking")?.state).toBe("en_route");
    expect(parseArrivalText("Just left")?.state).toBe("en_route");
  });
});
