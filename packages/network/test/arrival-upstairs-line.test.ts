import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival upstairs/in line", () => {
  test("upstairs and in-line cues are arrived", () => {
    expect(parseArrivalText("I'm upstairs")?.state).toBe("arrived");
    expect(parseArrivalText("I'm in line")?.state).toBe("arrived");
    expect(parseArrivalText("waiting in line")?.state).toBe("arrived");
    expect(parseArrivalText("leaving soon")?.state).not.toBe("arrived");
  });
});
