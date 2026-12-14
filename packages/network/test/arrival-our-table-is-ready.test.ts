import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-our-table-is-ready", () => {
  test("arrival-our-table-is-ready", () => {
    expect(parseArrivalText("Our table is ready")?.state).toBe("seated");
    expect(parseArrivalText("Got a table")?.state).toBe("seated");
  });
});
