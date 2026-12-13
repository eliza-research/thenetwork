import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-queue-out-the-door", () => {
  test("arrival-queue-out-the-door", () => {
    expect(parseArrivalText("Queue is out the door")?.state).toBe("venue_full");
    expect(parseArrivalText("Line out the door")?.state).toBe("venue_full");
  });
});
