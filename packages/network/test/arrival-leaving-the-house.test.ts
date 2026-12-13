import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-leaving-the-house", () => {
  test("arrival-leaving-the-house", () => {
    expect(parseArrivalText("Leaving the house now")?.state).toBe("en_route");
    expect(parseArrivalText("Leaving now")?.state).toBe("en_route");
  });
});
