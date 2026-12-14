import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-all-of-us-are-here", () => {
  test("arrival-all-of-us-are-here", () => {
    expect(parseArrivalText("All of us are here")?.state).toBe("met");
    expect(parseArrivalText("Found the group")?.state).toBe("met");
  });
});
