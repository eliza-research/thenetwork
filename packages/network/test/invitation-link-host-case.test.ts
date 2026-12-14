import { describe, expect, test } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";

const token = "Ab3_-".repeat(8) + "Ab3";

describe("member invitation links", () => {
  test("the scheme and host read in any case", () => {
    const app = { id: "peon" as const, domain: "peon.biz" };
    const link = memberInvitationLink(app, token);
    expect(isMemberInvitationLink(app, link)).toBe(true);
    expect(isMemberInvitationLink(app, link.replace("https://peon.biz", "HTTPS://PEON.BIZ"))).toBe(true);
    expect(isMemberInvitationLink(app, link.replace("peon.biz", "peon.biz."))).toBe(true);
  });

  test("the path and token stay exact", () => {
    const app = { id: "peon" as const, domain: "peon.biz" };
    const link = memberInvitationLink(app, token);
    expect(isMemberInvitationLink(app, link.replace("/join", "/JOIN"))).toBe(false);
    expect(isMemberInvitationLink(app, `${link}x`)).toBe(false);
    expect(isMemberInvitationLink(app, link.replace("peon.biz", "peon.biz.evil.example"))).toBe(false);
  });
});
