import { describe, expect, test } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";

describe("net-invitation-token-canonical", () => {
  test("net-invitation-token-canonical", () => {
    const app = { id: "friends", domain: "friends.example" } as never;
    const issued = memberInvitationLink(app, "A".repeat(43));
    expect(isMemberInvitationLink(app, issued)).toBe(true);
    expect(isMemberInvitationLink(app, issued.slice(0, -1) + "B")).toBe(false);
  });
});
