import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-in-a-minicab-now", () => {
  test("arrival-in-a-minicab-now", () => {
    expect(parseArrivalText("In a minicab now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
