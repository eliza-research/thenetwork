import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-outside-the-venue", () => {
  test("arrival-outside-the-venue", () => {
    expect(parseArrivalText("Outside the venue")?.state).toBe("arrived");
    expect(parseArrivalText("At the entrance")?.state).toBe("arrived");
  });
});
