import { describe, expect, test } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";

describe("net-invitation-link-token-trim", () => {
  test("net-invitation-link-token-trim", () => {
    const app = { id: "slop", domain: "slop.date" } as never;
    const token = "a".repeat(43);
    expect(isMemberInvitationLink(app, memberInvitationLink(app, ` ${token} `))).toBe(true);
  });
});
