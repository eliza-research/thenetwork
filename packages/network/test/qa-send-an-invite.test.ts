import { describe, expect, it } from "vitest";
import { networkQaCommand } from "../service/member-command.ts";

describe("send an invite", () => {
  it("reads as the invite/vouch question, like how do i invite a friend", () => {
    expect(networkQaCommand("how do i send an invite")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("Can I send an invite?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("how can i send invites")).toEqual({ kind: "invite_vouch" });
  });
  it("keeps existing and lane readings", () => {
    expect(networkQaCommand("how do i invite a friend")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("how do i send a message")).toBeUndefined();
  });
});
