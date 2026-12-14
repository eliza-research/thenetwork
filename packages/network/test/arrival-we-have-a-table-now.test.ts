import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-we-have-a-table-now", () => {
  test("arrival-we-have-a-table-now", () => {
    expect(parseArrivalText("We have a table now")?.state).toBe("seated");
    expect(parseArrivalText("Got a table")?.state).toBe("seated");
  });
});
