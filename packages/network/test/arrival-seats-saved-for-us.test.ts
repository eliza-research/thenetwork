import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-seats-saved-for-us", () => {
  test("arrival-seats-saved-for-us", () => {
    expect(parseArrivalText("Seats saved for us")?.state).toBe("seated");
    expect(parseArrivalText("Saved seats")?.state).toBe("seated");
  });
});
