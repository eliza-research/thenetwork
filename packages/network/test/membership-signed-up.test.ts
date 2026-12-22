import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("am i signed up", () => {
  it("reads as the membership question, like am i a member", () => {
    expect(memberQuestion("am i signed up")).toEqual({ kind: "membership", namedNetwork: false });
    expect(memberQuestion("Am I signed up for the network?")).toEqual({ kind: "membership", namedNetwork: true });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("am i a member")).toEqual({ kind: "membership", namedNetwork: false });
    expect(memberQuestion("am i in the network")).toEqual({ kind: "membership", namedNetwork: true });
    expect(memberQuestion("am i signed up for the gym")).toBeUndefined();
    expect(memberQuestion("am i signed up for dating")).toBeUndefined();
  });
});
