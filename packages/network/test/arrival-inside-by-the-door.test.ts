import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-inside-by-the-door", () => {
  test("arrival-inside-by-the-door", () => {
    expect(parseArrivalText("Inside by the door")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
