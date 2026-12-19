import { describe, expect, it } from "vitest";
import { parseOptOut, readClockBoundedRefusal } from "../src/replies.ts";

describe("parseOptOut ever-intensified refusal", () => {
  it("reads don't/do not/never ever as a likely opt-out like the plain form", () => {
    expect(parseOptOut("don't ever text me").match).toBe("likely");
    expect(parseOptOut("do not ever text me again").match).toBe("likely");
    expect(parseOptOut("never ever text me").match).toBe("likely");
    expect(parseOptOut("please don't ever message me again").match).toBe("likely");
    expect(parseOptOut("don't ever send me texts").match).toBe("likely");
    expect(parseOptOut("never ever send me texts").match).toBe("likely");
    expect(parseOptOut("never send me texts").match).toBe("likely");
    expect(parseOptOut("don't text me").match).toBe("likely");
  });
  it("keeps a clock-bounded ever-refusal as quiet hours, not an opt-out", () => {
    expect(parseOptOut("don't ever text me after 9pm").match).toBe("none");
    expect(readClockBoundedRefusal("don't ever text me after 9pm")).toEqual({ kind: "save", start: 21 });
    expect(parseOptOut("never ever text me before 7am").match).toBe("none");
    expect(parseOptOut("never ever send me texts after 9pm").match).toBe("none");
  });
  it("does not read a statement about the sender as an opt-out", () => {
    expect(parseOptOut("you don't ever send me texts").match).toBe("none");
    expect(parseOptOut("you don't send me texts").match).toBe("none");
    expect(parseOptOut("you never ever send me texts").match).toBe("none");
  });
});
