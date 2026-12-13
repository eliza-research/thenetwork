import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival inside/at the front", () => {
  test("inside and at-the-front cues are arrived", () => {
    expect(parseArrivalText("I'm inside")?.state).toBe("arrived");
    expect(parseArrivalText("I'm at the front")?.state).toBe("arrived");
    expect(parseArrivalText("I'm outside")?.state).toBe("arrived");
  });
});
