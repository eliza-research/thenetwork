import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-grabbed-us-seats", () => {
  test("arrival-grabbed-us-seats", () => {
    expect(parseArrivalText("Grabbed us seats")?.state).toBe("seated");
    expect(parseArrivalText("Grabbed seats")?.state).toBe("seated");
  });
});
