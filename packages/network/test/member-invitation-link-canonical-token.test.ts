import { describe, expect, test } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";

const app = { id: "ntwrk", domain: "ntwrk.party" } as const;
const link = (last: string) => memberInvitationLink(app, `${"A".repeat(42)}${last}`);

describe("member invitation link token", () => {
  test("only a token spelling an issued invitation can be a link", () => {
    for (const last of ["A", "Q", "g", "w", "0", "8"]) expect(isMemberInvitationLink(app, link(last))).toBe(true);
    for (const last of ["B", "-", "_"]) expect(isMemberInvitationLink(app, link(last))).toBe(false);
  });

  test("length, alphabet, and prefix still gate the link", () => {
    expect(isMemberInvitationLink(app, memberInvitationLink(app, "A".repeat(42)))).toBe(false);
    expect(isMemberInvitationLink(app, memberInvitationLink(app, `${"A".repeat(42)}+`))).toBe(false);
    expect(isMemberInvitationLink(app, `https://example.com/join#invite=${"A".repeat(43)}`)).toBe(false);
  });
});
