import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-found-us-a-table", () => {
  test("arrival-found-us-a-table", () => {
    expect(parseArrivalText("Found us a table")?.state).toBe("seated");
    expect(parseArrivalText("Found a table")?.state).toBe("seated");
  });
});
