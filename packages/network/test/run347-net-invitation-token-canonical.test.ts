import { describe, expect, test } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";

describe("net-invitation-token-canonical", () => {
  test("net-invitation-token-canonical", () => {
    const app = { id: "friends", domain: "friends.example" } as never;
    const issued = memberInvitationLink(app, "A".repeat(43));
    expect(isMemberInvitationLink(app, issued)).toBe(true);
    expect(isMemberInvitationLink(app, issued.slice(0, -1) + "B")).toBe(false);
  });
  test("run350 follow-up", () => {
    const app = { id: "friends", domain: "friends.example" } as never;
    const base = memberInvitationLink(app, "A".repeat(43));
    for (const c of "AEIMQUYcgkosw048") expect(isMemberInvitationLink(app, base.slice(0, -1) + c)).toBe(true);
    for (const c of ["B", "a", "-", "_", "1", "z"]) expect(isMemberInvitationLink(app, base.slice(0, -1) + c)).toBe(false);
  });
});

