import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("net-arrival-got-a-seat", () => {
  test("net-arrival-got-a-seat", () => {
    expect(parseArrivalText("got a seat")?.state).toBe("seated");
  });
});
