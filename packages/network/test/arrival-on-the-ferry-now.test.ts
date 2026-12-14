import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-the-ferry-now", () => {
  test("arrival-on-the-ferry-now", () => {
    expect(parseArrivalText("On the ferry now")?.state).toBe("en_route");
    expect(parseArrivalText("Walking over")?.state).toBe("en_route");
  });
});
