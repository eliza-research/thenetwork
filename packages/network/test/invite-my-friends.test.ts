import { describe, expect, it } from "vitest";
import { networkQaCommand } from "../service/member-command.ts";

describe("invite my friends", () => {
  it("reads as the invite/vouch question", () => {
    expect(networkQaCommand("how do i invite my friends?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("can i invite my friends?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("can i invite people?")).toEqual({ kind: "invite_vouch" });
  });

  it("keeps existing and unrelated readings", () => {
    expect(networkQaCommand("how do i invite friends?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("can i invite someone?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("how do i invite my coworker?")).toBeUndefined();
    expect(networkQaCommand("can i invite people to dinner?")).toBeUndefined();
  });
});
