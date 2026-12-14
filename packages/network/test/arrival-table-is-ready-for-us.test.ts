import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-table-is-ready-for-us", () => {
  test("arrival-table-is-ready-for-us", () => {
    expect(parseArrivalText("Table is ready for us")?.state).toBe("seated");
    expect(parseArrivalText("Got a table")?.state).toBe("seated");
  });
});
