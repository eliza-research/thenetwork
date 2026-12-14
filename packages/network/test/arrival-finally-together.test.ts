import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-finally-together", () => {
  test("arrival-finally-together", () => {
    expect(parseArrivalText("Finally together")?.state).toBe("met");
    expect(parseArrivalText("We're together")?.state).toBe("met");
  });
});
