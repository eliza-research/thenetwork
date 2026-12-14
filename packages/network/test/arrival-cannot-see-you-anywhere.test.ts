import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-cannot-see-you-anywhere", () => {
  test("arrival-cannot-see-you-anywhere", () => {
    expect(parseArrivalText("Cannot see you anywhere")?.state).toBe("cannot_find");
    expect(parseArrivalText("Looking for you")?.state).toBe("cannot_find");
  });
});
