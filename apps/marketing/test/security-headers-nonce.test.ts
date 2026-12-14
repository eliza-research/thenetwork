import { describe, expect, it } from "vitest";
import { commandCenterSecurityHeaders } from "../src/web-assets.ts";

describe("commandCenterSecurityHeaders nonce", () => {
  it("keeps a plain nonce", () => {
    expect(commandCenterSecurityHeaders({ nonce: "abc123" })["Content-Security-Policy"]).toContain("'nonce-abc123'");
    expect(commandCenterSecurityHeaders()["Content-Security-Policy"]).not.toContain("nonce-");
  });
  it("drops a nonce that would break out of the policy", () => {
    const csp = commandCenterSecurityHeaders({ nonce: "x'; script-src *" })["Content-Security-Policy"]!;
    expect(csp).not.toContain("script-src *");
    expect(csp).not.toContain("nonce-");
  });
});
