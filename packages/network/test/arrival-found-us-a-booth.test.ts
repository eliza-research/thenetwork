import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-found-us-a-booth", () => {
  test("arrival-found-us-a-booth", () => {
    expect(parseArrivalText("Found us a booth")?.state).toBe("seated");
    expect(parseArrivalText("Found a booth")?.state).toBe("seated");
  });
});
