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
});

describe("third-person contact statements", () => {
  it("does not read a statement about another person as a STOP", () => {
    for (const text of [
      "Guys never text me back",
      "they never message me",
      "matches don't message me first",
      "I hate it when people don't text me back",
      "he gave me the wrong number",
      "Wrong number of seats, we need two more",
      "Me dio el número equivocado",
      "Hi, guys never text me back",
      "He gave me the wrong number, don't blame him",
      "people don't ever text me back",
      "they never send me texts",
      "Sam won't stop texting me",
      "she wants to stop texting me",
    ]) {
      expect(optOutPhrase(text)).toBe(false);
      expect(parseOptOut(text).match).toBe("none");
    }
  });

  it("still reads a direct refusal as a STOP", () => {
    for (const text of [
      "I love dogs, please never text me again",
      "please never text me again",
      "never text me again",
      "you should never text me again",
      "i told you never text me again",
      "this is the wrong number",
      "wrong number",
      "you have the wrong number",
      "wrong number, stop",
      "número equivocado",
      "tienes el numero equivocado",
      "stop texting me at 2 a.m.",
      "don't text me at work",
      "don't text me on Saturdays",
      "guys never text me back, unsubscribe",
      "thank you don't send me any more texts",
    ]) {
      expect(optOutPhrase(text)).toBe(true);
      expect(parseOptOut(text).match).toBe("likely");
    }
  });
});
