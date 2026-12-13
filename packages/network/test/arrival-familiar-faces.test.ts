import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival familiar faces", () => {
  test("no familiar faces / don't recognize anyone is cannot-find", () => {
    expect(parseArrivalText("No familiar faces here")?.state).toBe("cannot_find");
    expect(parseArrivalText("I don't recognize anyone here")?.state).toBe("cannot_find");
    expect(parseArrivalText("Can't find you")?.state).toBe("cannot_find");
  });
});
