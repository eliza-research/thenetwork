import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-no-room-to-stand", () => {
  test("arrival-no-room-to-stand", () => {
    expect(parseArrivalText("No room to stand")?.state).toBe("venue_full");
    expect(parseArrivalText("No tables left")?.state).toBe("venue_full");
  });
});
