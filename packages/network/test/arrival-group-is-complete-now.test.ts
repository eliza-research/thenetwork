import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-group-is-complete-now", () => {
  test("arrival-group-is-complete-now", () => {
    expect(parseArrivalText("Group is complete now")?.state).toBe("met");
    expect(parseArrivalText("Found the group")?.state).toBe("met");
  });
});
