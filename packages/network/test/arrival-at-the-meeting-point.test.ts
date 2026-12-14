import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-at-the-meeting-point", () => {
  test("arrival-at-the-meeting-point", () => {
    expect(parseArrivalText("At the meeting point")?.state).toBe("arrived");
    expect(parseArrivalText("At the entrance")?.state).toBe("arrived");
  });
});
