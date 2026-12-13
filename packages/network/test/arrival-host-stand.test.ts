import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival host stand", () => {
  test("host stand and checked-in-with-host cues are arrived", () => {
    expect(parseArrivalText("I'm at the host stand")?.state).toBe("arrived");
    expect(parseArrivalText("Checked in with the host")?.state).toBe("arrived");
    expect(parseArrivalText("I'm outside")?.state).toBe("arrived");
  });
});
