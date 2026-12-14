import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-at-the-front-desk", () => {
  test("arrival-at-the-front-desk", () => {
    expect(parseArrivalText("At the front desk")?.state).toBe("arrived");
    expect(parseArrivalText("At the entrance")?.state).toBe("arrived");
  });
});
