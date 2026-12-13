import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-in-a-rideshare", () => {
  test("arrival-in-a-rideshare", () => {
    expect(parseArrivalText("In a rideshare")?.state).toBe("en_route");
    expect(parseArrivalText("In an Uber")?.state).toBe("en_route");
  });
});
