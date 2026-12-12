import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("found seats seated cue", () => {
  it("reads seat forms as seated, not met", () => {
    for (const body of ["found seats", "got seats", "got a seat", "grabbed a seat", "grabbed seats", "got a table"]) {
      expect(parseArrivalText(body)?.state).toBe("seated");
    }
  });
});
