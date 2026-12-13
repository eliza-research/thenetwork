import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";
describe("parseArrivalText venue_closed tails", () => {
  it("reads closed-for-good / out-of-business / doors-shut as venue_closed", () => {
    expect(parseArrivalText("closed for good")?.state).toBe("venue_closed");
    expect(parseArrivalText("they're out of business")?.state).toBe("venue_closed");
    expect(parseArrivalText("doors are shut")?.state).toBe("venue_closed");
    expect(parseArrivalText("the cafe is closed")?.state).toBe("venue_closed");
  });
  it("controls: open doors name no closure", () => {
    expect(parseArrivalText("doors are open")).toBeUndefined();
  });
});
