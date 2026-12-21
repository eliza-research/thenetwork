import { describe, expect, it } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { codePage, consentsPage, messagePage, signupCompletePage } from "../src/pages.ts";

const app = defaultApps().ntwrk;
const cspOf = (r: Response) => r.headers.get("content-security-policy")!;
const formActionOf = (r: Response) => /form-action [^;]*/.exec(cspOf(r))![0]!;

describe("mcp pages URL sanitization, retry view fallback, and CSP form-action hardening", () => {
  it("drops unsafe lanesUrl values in signupCompletePage and falls back to /lanes", async () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,<svg>", "//evil.example/lanes", "https://evil.example/lanes\r\n"]) {
      const html = await signupCompletePage(app, { lanesUrl: bad }).text();
      expect(html).toContain('href="/lanes"');
      expect(html).not.toContain("javascript:");
      expect(html).not.toContain("data:text/html");
      expect(html).not.toContain("evil.example");
    }
    const safeHtml = await signupCompletePage(app, { lanesUrl: "https://ntwrk.party/lanes" }).text();
    expect(safeHtml).toContain('href="https://ntwrk.party/lanes"');
  });

  it("drops unsafe lanesUrl values in consentsPage while keeping valid https and relative paths", async () => {
    const badHtml = await consentsPage(app, [], () => "Dec 21", { lanesUrl: "javascript:alert(1)" }).text();
    expect(badHtml).not.toContain("javascript:");

    const protocolRelHtml = await consentsPage(app, [], () => "Dec 21", { lanesUrl: "//evil.example/lanes" }).text();
    expect(protocolRelHtml).not.toContain("evil.example");

    const okHtml = await consentsPage(app, [], () => "Dec 21", { lanesUrl: "https://ntwrk.party/lanes" }).text();
    expect(okHtml).toContain('href="https://ntwrk.party/lanes"');
  });

  it("uses the unavailable message view when Please try again receives an unsafe retryPath", async () => {
    const withoutRetry = await messagePage(app, "Please try again", "Temporary outage.", 503).text();
    const withUnsafeRetry = await messagePage(app, "Please try again", "Temporary outage.", 503, "//evil.example/retry").text();
    const withSafeRetry = await messagePage(app, "Please try again", "Temporary outage.", 503, "/oauth/authorize?rid=1").text();

    expect(withUnsafeRetry).toBe(withoutRetry);
    expect(withUnsafeRetry).not.toContain("evil.example");
    expect(withSafeRetry).toContain('href="/oauth/authorize?rid=1"');
  });

  it("rejects CSP wildcard, scheme-only, and non-origin formTargets", () => {
    for (const bad of ["*", "https:", "http:", "'unsafe-inline'", "null", "https://client.example/callback"]) {
      expect(formActionOf(codePage(app, "rid", "0123", { redirectOrigin: bad }))).toBe("form-action 'self'");
    }
    expect(formActionOf(codePage(app, "rid", "0123", { redirectOrigin: "https://client.example" }))).toBe(
      "form-action 'self' https://client.example",
    );
    expect(formActionOf(codePage(app, "rid", "0123", { redirectOrigin: "http://127.0.0.1:5299" }))).toBe(
      "form-action 'self' http://127.0.0.1:5299",
    );
  });
});
