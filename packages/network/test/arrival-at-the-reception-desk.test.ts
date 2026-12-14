import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-at-the-reception-desk", () => {
  test("arrival-at-the-reception-desk", () => {
    expect(parseArrivalText("At the reception desk")?.state).toBe("arrived");
    expect(parseArrivalText("At the entrance")?.state).toBe("arrived");
  });
});
