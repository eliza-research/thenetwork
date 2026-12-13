import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival on patio", () => {
  test("on the patio is arrived", () => {
    expect(parseArrivalText("I'm on the patio")?.state).toBe("arrived");
    expect(parseArrivalText("I am on the patio")?.state).toBe("arrived");
    expect(parseArrivalText("I'm outside")?.state).toBe("arrived");
  });
});
