import { describe, expect, it } from "vitest";
import { smoke } from "./smoke.ts";

async function securityCheck(headers: Record<string, string>): Promise<boolean> {
  const fetchFn: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/") {
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html", ...headers } });
    }
    return new Response("missing", { status: 404 });
  };
  const checks = await smoke("https://example.invalid", "ntwrk", { fetchFn });
  return checks.find((check) => check.name === "/ has the security headers")?.ok ?? false;
}

describe("deploy smoke security headers", () => {
  it("accepts equivalent casing, spacing and HSTS directive order", async () => {
    await expect(securityCheck({
      "content-security-policy": "frame-ancestors  'NONE'",
      "strict-transport-security": "includeSubDomains; max-age=31536000",
      "x-frame-options": "deny",
      "x-content-type-options": "NoSniff",
    })).resolves.toBe(true);
  });

  it("still rejects a weaker header set", async () => {
    await expect(securityCheck({
      "content-security-policy": "frame-ancestors 'self'",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
    })).resolves.toBe(false);
    await expect(securityCheck({
      "content-security-policy": "frame-ancestors 'none'",
      "strict-transport-security": "max-age=31536000",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
    })).resolves.toBe(false);
  });
});
