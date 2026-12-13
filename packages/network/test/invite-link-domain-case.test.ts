import { describe, expect, it } from "vitest";
import { isMemberInvitationLink, memberInvitationLink } from "../src/invitation.ts";

const app = { id: "test" as never, domain: " Example.COM " };
const token = "A".repeat(43);

describe("member invitation link domain case", () => {
  it("builds a clean link from a padded upper-case domain", () => {
    const link = memberInvitationLink(app, token);
    expect(link.startsWith("https://example.com/")).toBe(true);
    expect(link).not.toContain(" ");
    expect(isMemberInvitationLink(app, link)).toBe(true);
  });
  it("reads an upper-case scheme and host as the same link", () => {
    const link = memberInvitationLink(app, token);
    expect(isMemberInvitationLink(app, link.replace("https://example.com", "HTTPS://EXAMPLE.COM"))).toBe(true);
  });
  it("controls: a foreign host or short token still fails", () => {
    const link = memberInvitationLink(app, token);
    expect(isMemberInvitationLink(app, link.replace("example.com", "evil.example"))).toBe(false);
    expect(isMemberInvitationLink(app, memberInvitationLink(app, "short"))).toBe(false);
  });
});
