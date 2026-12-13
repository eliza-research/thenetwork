import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";
describe("parseArrivalText venue_full tails", () => {
  it("reads standing-room-only / no-room-at-all / queue-out-the-door as venue_full", () => {
    expect(parseArrivalText("standing room only")?.state).toBe("venue_full");
    expect(parseArrivalText("no room at all")?.state).toBe("venue_full");
    expect(parseArrivalText("queue out the door")?.state).toBe("venue_full");
    expect(parseArrivalText("long wait")?.state).toBe("venue_full");
  });
  it("controls: plenty of room names no fullness", () => {
    expect(parseArrivalText("plenty of room")).toBeUndefined();
  });
});
