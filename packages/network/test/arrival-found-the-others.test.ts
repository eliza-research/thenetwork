import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-found-the-others", () => {
  test("arrival-found-the-others", () => {
    expect(parseArrivalText("Found the others")?.state).toBe("met");
    expect(parseArrivalText("Found the group")?.state).toBe("met");
  });
});
