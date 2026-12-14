import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-cant-see-anyone", () => {
  test("arrival-cant-see-anyone", () => {
    expect(parseArrivalText("I can't see anyone")?.state).toBe("cannot_find");
    expect(parseArrivalText("I don't see you")?.state).toBe("cannot_find");
  });
});
