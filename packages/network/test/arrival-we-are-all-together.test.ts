import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-we-are-all-together", () => {
  test("arrival-we-are-all-together", () => {
    expect(parseArrivalText("We are all together")?.state).toBe("met");
    expect(parseArrivalText("We're together")?.state).toBe("met");
  });
});
