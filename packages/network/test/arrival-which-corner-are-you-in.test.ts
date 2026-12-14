import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-which-corner-are-you-in", () => {
  test("arrival-which-corner-are-you-in", () => {
    expect(parseArrivalText("Which corner are you in")?.state).toBe("cannot_find");
    expect(parseArrivalText("Which entrance?")?.state).toBe("cannot_find");
  });
});
