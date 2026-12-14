import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-together-at-last", () => {
  test("arrival-together-at-last", () => {
    expect(parseArrivalText("Together at last")?.state).toBe("met");
    expect(parseArrivalText("We're together")?.state).toBe("met");
  });
});
