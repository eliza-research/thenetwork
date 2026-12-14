import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-at-our-table", () => {
  test("arrival-at-our-table", () => {
    expect(parseArrivalText("At our table")?.state).toBe("seated");
    expect(parseArrivalText("At a table")?.state).toBe("seated");
  });
});
