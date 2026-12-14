import { describe, expect, test } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";

describe("net-invitation-link-host-case", () => {
  test("net-invitation-link-host-case", () => {
    const app = { id: "ntwrk", domain: "ntwrk.party" } as never; const token = "A".repeat(43); const link = memberInvitationLink(app, token); expect(isMemberInvitationLink(app, link.replace("ntwrk.party", "NTWRK.PARTY."))).toBe(true);
    const app2 = { id: "ntwrk", domain: "ntwrk.party" } as never; const link2 = memberInvitationLink(app2, "A".repeat(43)); expect(isMemberInvitationLink(app2, link2)).toBe(true); expect(isMemberInvitationLink(app2, link2.replace("ntwrk.party", "evil.example"))).toBe(false);
  });
});
