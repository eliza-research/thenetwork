import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival no familiar face", () => {
  test("arrival no familiar face", () => {
    expect(parseArrivalText("I don't see a familiar face")?.state).toBe("cannot_find");
    expect(parseArrivalText("I can't find you")?.state).toBe("cannot_find");
  });
});
