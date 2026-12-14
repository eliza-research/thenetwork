import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-lost-inside", () => {
  test("arrival-lost-inside", () => {
    expect(parseArrivalText("Lost inside")?.state).toBe("cannot_find");
    expect(parseArrivalText("Where are you?")?.state).toBe("cannot_find");
  });
});
