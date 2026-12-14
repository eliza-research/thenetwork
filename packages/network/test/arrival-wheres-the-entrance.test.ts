import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-wheres-the-entrance", () => {
  test("arrival-wheres-the-entrance", () => {
    expect(parseArrivalText("Where's the entrance")?.state).toBe("cannot_find");
    expect(parseArrivalText("Where are you?")?.state).toBe("cannot_find");
  });
});
