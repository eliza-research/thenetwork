import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-grabbed-us-a-table", () => {
  test("arrival-grabbed-us-a-table", () => {
    expect(parseArrivalText("Grabbed us a table")?.state).toBe("seated");
    expect(parseArrivalText("Grabbed a table")?.state).toBe("seated");
  });
});
