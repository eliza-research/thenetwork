import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText can't see you", () => {
  test("the can't/cannot/can-not see forms read cannot-find like don't see", () => {
    expect(parseArrivalText("I don't see you")?.state).toBe("cannot_find");
    expect(parseArrivalText("I can't see you")?.state).toBe("cannot_find");
    expect(parseArrivalText("cannot see anyone")?.state).toBe("cannot_find");
    expect(parseArrivalText("can not see them")?.state).toBe("cannot_find");
  });

  test("seeing someone, or not seeing a thing, is not cannot-find", () => {
    expect(parseArrivalText("I can see you")?.state).not.toBe("cannot_find");
    expect(parseArrivalText("I can't see the menu")).toBeUndefined();
  });
});
