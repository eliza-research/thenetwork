import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-same-table", () => {
  test("arrival-same-table", () => {
    expect(parseArrivalText("We're at the same table")?.state).toBe("met");
    expect(parseArrivalText("Sitting together")?.state).toBe("met");
  });
});
