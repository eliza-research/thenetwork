import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-which-section-are-you-in", () => {
  test("arrival-which-section-are-you-in", () => {
    expect(parseArrivalText("Which section are you in")?.state).toBe("cannot_find");
    expect(parseArrivalText("Which entrance?")?.state).toBe("cannot_find");
  });
});
