import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-on-my-bike", () => {
  test("arrival-on-my-bike", () => {
    expect(parseArrivalText("On my bike now")?.state).toBe("en_route");
    expect(parseArrivalText("In an Uber")?.state).toBe("en_route");
  });
});
