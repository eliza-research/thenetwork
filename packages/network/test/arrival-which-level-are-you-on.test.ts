import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-which-level-are-you-on", () => {
  test("arrival-which-level-are-you-on", () => {
    expect(parseArrivalText("Which level are you on")?.state).toBe("cannot_find");
    expect(parseArrivalText("Which entrance?")?.state).toBe("cannot_find");
  });
});
