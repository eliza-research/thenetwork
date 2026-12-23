import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("am i registered", () => {
  it("reads as the membership question, like am i a member", () => {
    expect(memberQuestion("am i registered")).toEqual({ kind: "membership", namedNetwork: false });
    expect(memberQuestion("Am I registered?")).toEqual({ kind: "membership", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("am i a member")).toEqual({ kind: "membership", namedNetwork: false });
    expect(memberQuestion("am i in the network")).toEqual({ kind: "membership", namedNetwork: true });
    expect(memberQuestion("am i registered for dinner")).toBeUndefined();
  });
});
