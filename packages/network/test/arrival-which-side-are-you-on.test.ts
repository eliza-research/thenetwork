import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-which-side-are-you-on", () => {
  test("arrival-which-side-are-you-on", () => {
    expect(parseArrivalText("Which side are you on")?.state).toBe("cannot_find");
    expect(parseArrivalText("Which entrance?")?.state).toBe("cannot_find");
  });
});
