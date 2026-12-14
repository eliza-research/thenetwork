import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-inside-the-building", () => {
  test("arrival-inside-the-building", () => {
    expect(parseArrivalText("Inside the building")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
