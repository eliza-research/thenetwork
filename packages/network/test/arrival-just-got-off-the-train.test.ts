import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival just got off the train", () => {
  test("arrival just got off the train", () => {
    expect(parseArrivalText("Just got off the train")?.state).toBe("en_route");
    expect(parseArrivalText("On my way")?.state).toBe("en_route");
  });
});
