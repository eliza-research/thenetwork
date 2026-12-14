import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-looking-around-for-you", () => {
  test("arrival-looking-around-for-you", () => {
    expect(parseArrivalText("Looking around for you")?.state).toBe("cannot_find");
    expect(parseArrivalText("Looking for you")?.state).toBe("cannot_find");
  });
});
