import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-we-got-our-table", () => {
  test("arrival-we-got-our-table", () => {
    expect(parseArrivalText("We got our table")?.state).toBe("seated");
    expect(parseArrivalText("Got a table")?.state).toBe("seated");
  });
});
