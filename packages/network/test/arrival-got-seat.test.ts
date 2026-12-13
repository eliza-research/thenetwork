import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival got a seat", () => {
  test("got-a-seat and have-a-table cues are seated", () => {
    expect(parseArrivalText("got a seat")?.state).toBe("seated");
    expect(parseArrivalText("I have a table")?.state).toBe("seated");
    expect(parseArrivalText("got a table")?.state).toBe("seated");
  });
});
