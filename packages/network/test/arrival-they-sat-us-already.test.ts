import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-they-sat-us-already", () => {
  test("arrival-they-sat-us-already", () => {
    expect(parseArrivalText("They sat us already")?.state).toBe("seated");
    expect(parseArrivalText("Got a table")?.state).toBe("seated");
  });
});
