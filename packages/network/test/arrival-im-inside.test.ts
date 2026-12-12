import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("I'm inside arrival cue", () => {
  it("reads inside forms as arrived like the outside forms", () => {
    expect(parseArrivalText("I'm inside")?.state).toBe("arrived");
    expect(parseArrivalText("we're inside")?.state).toBe("arrived");
    expect(parseArrivalText("im inside")?.state).toBe("arrived");
    expect(parseArrivalText("I am inside")?.state).toBe("arrived");
    expect(parseArrivalText("I'm outside")?.state).toBe("arrived");
  });

  it("keeps a bare inside unread", () => {
    expect(parseArrivalText("inside")).toBeUndefined();
  });
});
