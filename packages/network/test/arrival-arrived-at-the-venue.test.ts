import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-arrived-at-the-venue", () => {
  test("arrival-arrived-at-the-venue", () => {
    expect(parseArrivalText("Arrived at the venue")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
