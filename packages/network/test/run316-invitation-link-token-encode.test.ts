import { describe, expect, test } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";

describe("invitation-link-token-encode", () => {
  test("invitation-link-token-encode", () => {
    const app = { id: "ntwrk", domain: "example.com" } as never;
    expect(memberInvitationLink(app, "a#b c")).toContain("#invite=a%23b%20c");
    expect(isMemberInvitationLink(app, memberInvitationLink(app, "a".repeat(43)))).toBe(true);
  });
});
