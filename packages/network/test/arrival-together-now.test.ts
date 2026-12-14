import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-together-now", () => {
  test("arrival-together-now", () => {
    expect(parseArrivalText("Together now")?.state).toBe("met");
    expect(parseArrivalText("We're together")?.state).toBe("met");
  });
});
