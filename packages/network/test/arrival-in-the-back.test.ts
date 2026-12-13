import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival in the back", () => {
  test("in/at the back cues are arrived", () => {
    expect(parseArrivalText("I'm in the back")?.state).toBe("arrived");
    expect(parseArrivalText("I'm at the back")?.state).toBe("arrived");
    expect(parseArrivalText("I'm outside")?.state).toBe("arrived");
  });
});
