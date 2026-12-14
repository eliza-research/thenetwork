import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-with-the-group-now", () => {
  test("arrival-with-the-group-now", () => {
    expect(parseArrivalText("With the group now")?.state).toBe("met");
    expect(parseArrivalText("Found the group")?.state).toBe("met");
  });
});
