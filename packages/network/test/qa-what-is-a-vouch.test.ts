import { describe, expect, it } from "vitest";
import { networkQaCommand } from "../service/member-command.ts";

describe("what is a vouch", () => {
  it("reads as the invite/vouch question, like how do vouches work", () => {
    expect(networkQaCommand("what is a vouch")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("What are vouches?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("what is an invite")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("what are invites")).toEqual({ kind: "invite_vouch" });
  });
  it("keeps existing and lane readings", () => {
    expect(networkQaCommand("how do vouches work")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("what is a voucher")).toBeUndefined();
    expect(networkQaCommand("what is a vouch for")).toBeUndefined();
  });
});
