import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-booth-is-ready", () => {
  test("arrival-booth-is-ready", () => {
    expect(parseArrivalText("Our booth is ready")?.state).toBe("seated");
    expect(parseArrivalText("Got a table")?.state).toBe("seated");
  });
});
