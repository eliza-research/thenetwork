import { describe, expect, it } from "vitest";
import { vouchMemberCommand } from "../service/member-command.ts";

describe("VOUCH BALANCE", () => {
  it("asks for vouch status instead of issuing a code named BALANCE", () => {
    expect(vouchMemberCommand("VOUCH BALANCE")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("VOUCH ALLOWANCE")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("vouch balance")).toEqual({ kind: "status" });
  });

  it("keeps status and real code readings", () => {
    expect(vouchMemberCommand("VOUCH STATUS")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("MY VOUCH BALANCE")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("VOUCH BADCODE")).toEqual({
      kind: "issue",
      targetKind: "code",
      code: "BADCODE",
    });
    expect(vouchMemberCommand("VOUCH K7M4P9Q2")).toEqual({
      kind: "issue",
      targetKind: "code",
      code: "K7M4P9Q2",
    });
    expect(vouchMemberCommand("vouch Maya")).toBeUndefined();
  });
});
