import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-all-together-now", () => {
  test("arrival-all-together-now", () => {
    expect(parseArrivalText("All together now")?.state).toBe("met");
    expect(parseArrivalText("We're together")?.state).toBe("met");
  });
});
