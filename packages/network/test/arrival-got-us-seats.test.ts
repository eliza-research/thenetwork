import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-got-us-seats", () => {
  test("arrival-got-us-seats", () => {
    expect(parseArrivalText("Got us seats")?.state).toBe("seated");
    expect(parseArrivalText("Got us a table")?.state).toBe("seated");
  });
});
