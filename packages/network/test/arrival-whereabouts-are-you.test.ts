import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-whereabouts-are-you", () => {
  test("arrival-whereabouts-are-you", () => {
    expect(parseArrivalText("Whereabouts are you")?.state).toBe("cannot_find");
    expect(parseArrivalText("Looking for you")?.state).toBe("cannot_find");
  });
});
