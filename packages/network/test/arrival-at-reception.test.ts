import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival at reception", () => {
  test("arrival at reception", () => {
    expect(parseArrivalText("I'm at reception")?.state).toBe("arrived");
    expect(parseArrivalText("I'm by the front desk")?.state).toBe("arrived");
    expect(parseArrivalText("I'm here")?.state).toBe("arrived");
  });
});
