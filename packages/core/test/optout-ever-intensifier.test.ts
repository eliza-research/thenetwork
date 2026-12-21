import { describe, expect, it } from "vitest";
import { optOutPhrase, parseOptOut, readClockBoundedRefusal } from "../src/replies.ts";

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

  it("reads again before the verb as a likely opt-out like the plain form", () => {
    expect(parseOptOut("never again text me").match).toBe("likely");
    expect(parseOptOut("never again contact me").match).toBe("likely");
    expect(parseOptOut("don't ever again text me").match).toBe("likely");
    expect(parseOptOut("do not ever again message me").match).toBe("likely");
    expect(parseOptOut("please never again message me").match).toBe("likely");
    expect(parseOptOut("never again send me texts").match).toBe("likely");
    expect(parseOptOut("don't ever again send me texts").match).toBe("likely");
    expect(optOutPhrase("never again text me")).toBe(true);
    expect(optOutPhrase("don't ever again text me")).toBe(true);
  });
  it("keeps a clock-bounded again-refusal as quiet hours, not an opt-out", () => {
    expect(parseOptOut("never again text me after 9pm").match).toBe("none");
    expect(readClockBoundedRefusal("never again text me after 9pm")).toEqual({ kind: "save", start: 21 });
    expect(parseOptOut("never again text me before 7am").match).toBe("none");
    expect(readClockBoundedRefusal("never again text me before 7am")).toEqual({ kind: "save", end: 7 });
    expect(parseOptOut("don't ever again text me after 9pm").match).toBe("none");
    expect(parseOptOut("never again send me texts after 9pm").match).toBe("none");
  });
  it("does not read an again statement about the sender as an opt-out", () => {
    expect(parseOptOut("you never again send me texts").match).toBe("none");
    expect(parseOptOut("you don't ever again send me texts").match).toBe("none");
  });
});
