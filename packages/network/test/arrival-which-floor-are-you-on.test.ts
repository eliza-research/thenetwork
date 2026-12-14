import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-which-floor-are-you-on", () => {
  test("arrival-which-floor-are-you-on", () => {
    expect(parseArrivalText("Which floor are you on")?.state).toBe("cannot_find");
    expect(parseArrivalText("Which entrance?")?.state).toBe("cannot_find");
  });
});
