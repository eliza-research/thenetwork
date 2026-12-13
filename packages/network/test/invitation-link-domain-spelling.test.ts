import { describe, expect, test } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";
describe("invitation link domain spelling", () => {
  test("padded capitalised domain builds the canonical link", () => {
    const token = "a".repeat(43);
    const canonical = memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" } as never, token);
    expect(memberInvitationLink({ id: "ntwrk", domain: " NTWRK.party " } as never, token)).toBe(canonical);
    expect(isMemberInvitationLink({ id: "ntwrk", domain: " NTWRK.party " } as never, canonical)).toBe(true);
  });
});
