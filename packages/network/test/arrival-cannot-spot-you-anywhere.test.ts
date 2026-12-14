import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-cannot-spot-you-anywhere", () => {
  test("arrival-cannot-spot-you-anywhere", () => {
    expect(parseArrivalText("Cannot spot you anywhere")?.state).toBe("cannot_find");
    expect(parseArrivalText("Looking for you")?.state).toBe("cannot_find");
  });
});
