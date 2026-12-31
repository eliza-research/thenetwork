import { describe, expect, it } from "vitest";
import { optOutPhrase, parseOptOut } from "../src/replies.ts";

describe("negated take/leave opt-out phrasing", () => {
  it("does not read a negated list removal as an opt-out", () => {
    expect(optOutPhrase("do not take me off your list")).toBe(false);
    expect(optOutPhrase("don't take me off this list")).toBe(false);
    expect(optOutPhrase("never take me off your list")).toBe(false);
    expect(parseOptOut("do not take me off your list").match).toBe("none");
  });
  it("does not read a negated leave-me-alone as an opt-out", () => {
    expect(optOutPhrase("I don't want you to leave me alone")).toBe(false);
    expect(parseOptOut("I don't want you to leave me alone").match).toBe("none");
  });
  it("does not read an ever-intensified negation as an opt-out", () => {
    expect(optOutPhrase("don't ever take me off the list")).toBe(false);
    expect(optOutPhrase("do not ever leave me alone")).toBe(false);
    expect(parseOptOut("don't ever take me off the list").match).toBe("none");
  });
  it("still reads the unnegated forms as opt-outs", () => {
    expect(optOutPhrase("take me off your list")).toBe(true);
    expect(optOutPhrase("leave me alone")).toBe(true);
    expect(optOutPhrase("don't remove me from this list")).toBe(false);
    expect(optOutPhrase("don't get me wrong, stop texting me")).toBe(true);
    expect(optOutPhrase("don't take me off the list and stop texting me")).toBe(true);
  });
});
