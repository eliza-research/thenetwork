import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-where-is-the-entrance", () => {
  test("arrival-where-is-the-entrance", () => {
    expect(parseArrivalText("Where is the entrance?")?.state).toBe("cannot_find");
    expect(parseArrivalText("Where are you?")?.state).toBe("cannot_find");
  });
});
