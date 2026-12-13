import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("can not find/spot arrival cue", () => {
  it("reads the two-word can not like cannot and can't", () => {
    expect(parseArrivalText("I can not find you")?.state).toBe("cannot_find");
    expect(parseArrivalText("can not spot the group")?.state).toBe("cannot_find");
    expect(parseArrivalText("cannot find you")?.state).toBe("cannot_find");
    expect(parseArrivalText("can't spot you")?.state).toBe("cannot_find");
  });

  it("does not read a plain can find as cannot-find", () => {
    expect(parseArrivalText("I can find you")?.state).not.toBe("cannot_find");
  });
});
