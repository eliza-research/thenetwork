import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-by-the-entrance", () => {
  test("arrival-by-the-entrance", () => {
    expect(parseArrivalText("By the entrance")?.state).toBe("arrived");
    expect(parseArrivalText("At the entrance")?.state).toBe("arrived");
  });
});
