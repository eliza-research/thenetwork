import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("looking for him/her cannot-find cue", () => {
  it("reads him/her locate forms as cannot_find like you forms", () => {
    for (const body of ["looking for him", "looking for her", "I don't see him", "I don't see her", "looking for you"]) {
      expect(parseArrivalText(body)?.state).toBe("cannot_find");
    }
  });
});
