import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-reunited-at-last", () => {
  test("arrival-reunited-at-last", () => {
    expect(parseArrivalText("Reunited at last")?.state).toBe("met");
    expect(parseArrivalText("We're together")?.state).toBe("met");
  });
});
