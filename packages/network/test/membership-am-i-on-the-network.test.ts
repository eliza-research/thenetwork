import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("am i on the network", () => {
  it("reads as the membership question, like am i in the network", () => {
    expect(memberQuestion("am i on the network")).toEqual({ kind: "membership", namedNetwork: true });
    expect(memberQuestion("Am I on the network?")).toEqual({ kind: "membership", namedNetwork: true });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("am i in the network")).toEqual({ kind: "membership", namedNetwork: true });
    expect(memberQuestion("am i a member")).toEqual({ kind: "membership", namedNetwork: false });
    expect(memberQuestion("am i on the patio")).toBeUndefined();
  });
});
