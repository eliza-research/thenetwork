import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-dont-see-the-group", () => {
  test("arrival-dont-see-the-group", () => {
    expect(parseArrivalText("I don't see the group")?.state).toBe("cannot_find");
    expect(parseArrivalText("I don't see you")?.state).toBe("cannot_find");
  });
});
