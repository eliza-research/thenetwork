import { describe, expect, it } from "vitest";
import { vouchMemberCommand } from "../service/member-command.ts";

describe("how many vouches do i have", () => {
  it("reads as the vouch status command, like my vouches", () => {
    expect(vouchMemberCommand("how many vouches do i have")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("Do I have any vouches?")).toEqual({ kind: "status" });
  });
  it("keeps existing and lane readings", () => {
    expect(vouchMemberCommand("my vouches")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("vouch status")).toEqual({ kind: "status" });
    expect(vouchMemberCommand("how many vouches does she have")).toBeUndefined();
    expect(vouchMemberCommand("do i have any matches")).toBeUndefined();
  });
});
