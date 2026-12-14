import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-inside-the-venue", () => {
  test("arrival-inside-the-venue", () => {
    expect(parseArrivalText("Inside the venue")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
