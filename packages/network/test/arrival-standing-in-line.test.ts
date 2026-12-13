import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-standing-in-line", () => {
  test("arrival-standing-in-line", () => {
    expect(parseArrivalText("Standing in line")?.state).toBe("arrived");
    expect(parseArrivalText("Standing outside")?.state).toBe("arrived");
  });
});
