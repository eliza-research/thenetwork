import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-we-are-at-our-table", () => {
  test("arrival-we-are-at-our-table", () => {
    expect(parseArrivalText("We are at our table")?.state).toBe("seated");
    expect(parseArrivalText("Got a table")?.state).toBe("seated");
  });
});
