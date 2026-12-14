import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-just-got-inside", () => {
  test("arrival-just-got-inside", () => {
    expect(parseArrivalText("Just got inside")?.state).toBe("arrived");
    expect(parseArrivalText("Just arrived")?.state).toBe("arrived");
  });
});
