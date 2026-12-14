import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-which-room-are-you-in", () => {
  test("arrival-which-room-are-you-in", () => {
    expect(parseArrivalText("Which room are you in")?.state).toBe("cannot_find");
    expect(parseArrivalText("Which entrance?")?.state).toBe("cannot_find");
  });
});
