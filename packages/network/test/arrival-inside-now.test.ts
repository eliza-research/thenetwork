import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-inside-now", () => {
  test("arrival-inside-now", () => {
    expect(parseArrivalText("Inside now")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
