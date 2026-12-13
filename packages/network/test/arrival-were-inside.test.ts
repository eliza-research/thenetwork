import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText plural inside arrival", () => {
  test("we're inside/indoors and we just got in/here read arrived like we're here", () => {
    expect(parseArrivalText("we're here")?.state).toBe("arrived");
    expect(parseArrivalText("we're inside")?.state).toBe("arrived");
    expect(parseArrivalText("we are indoors")?.state).toBe("arrived");
    expect(parseArrivalText("we just got in")?.state).toBe("arrived");
    expect(parseArrivalText("we just got here")?.state).toBe("arrived");
  });
  test("not-inside-yet stays unarrived", () => {
    expect(parseArrivalText("we're not inside yet")).toBeUndefined();
  });
});
