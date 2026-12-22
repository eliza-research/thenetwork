import { describe, expect, it } from "vitest";
import { vouchMemberCommand } from "../service/member-command.ts";

describe("what is my vouch balance", () => {
  it("reads as the vouch status command, like my vouch balance", () => {
    expect(vouchMemberCommand("what is my vouch balance")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("What's my vouch balance?")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("what is my vouch status")).toEqual({ kind: "status" });
  });
  it("keeps existing and lane readings", () => {
    expect(vouchMemberCommand("my vouch balance")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("vouch status")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("what is my balance")).toBeUndefined();
    expect(vouchMemberCommand("what is her vouch balance")).toBeUndefined();
  });
});
