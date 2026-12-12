import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("we're all here met cue", () => {
  it("reads we're all here / everyone is here as whole-roster met", () => {
    for (const body of ["we're all here", "we are all here", "everyone is here", "everybody's here", "all here together"]) {
      expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true });
    }
  });
});
