import { describe, expect, it } from "vitest";
import { smoke } from "./smoke.ts";

async function securityHeaderOk(headers: Record<string, string>): Promise<boolean> {
  const fetchFn: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname !== "/") return new Response("missing", { status: 404 });
    return new Response("<html></html>", {
      status: 200,
      headers: { "content-type": "text/html", ...headers },
    });
  };
  const checks = await smoke("https://example.invalid", "ntwrk", { fetchFn });
  return checks.find(check => check.name === "/ has the security headers")?.ok ?? false;
}

const healthy = {
  "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};

describe("deploy smoke security headers", () => {
  it("accepts equivalent directive and token casing", async () => {
    await expect(securityHeaderOk(healthy)).resolves.toBe(true);
    await expect(securityHeaderOk({
      "content-security-policy": "default-src 'self'; Frame-Ancestors 'NONE'",
      "strict-transport-security": "MAX-AGE=31536000; INCLUDESUBDOMAINS",
      "x-frame-options": "deny",
      "x-content-type-options": "NoSniff",
    })).resolves.toBe(true);
    await expect(securityHeaderOk({
      ...healthy,
      "content-security-policy": "frame-ancestors    'none'",
      "strict-transport-security": "max-age = 31536000 ; includeSubDomains",
    })).resolves.toBe(true);
  });

  it("still rejects weaker or duplicated security headers", async () => {
    await expect(securityHeaderOk({
      ...healthy,
      "content-security-policy": "frame-ancestors 'self'",
    })).resolves.toBe(false);
    await expect(securityHeaderOk({
      ...healthy,
      "content-security-policy": "frame-ancestors 'none'; frame-ancestors 'none'",
    })).resolves.toBe(false);
    await expect(securityHeaderOk({
      ...healthy,
      "strict-transport-security": "max-age=31536000",
    })).resolves.toBe(false);
    await expect(securityHeaderOk({
      ...healthy,
      "strict-transport-security": "max-age=31536000; include SubDomains",
    })).resolves.toBe(false);
    await expect(securityHeaderOk({
      ...healthy,
      "strict-transport-security": "max - age=31536000; includeSubDomains",
    })).resolves.toBe(false);
    await expect(securityHeaderOk({
      ...healthy,
      "x-frame-options": "SAMEORIGIN",
    })).resolves.toBe(false);
    await expect(securityHeaderOk({
      ...healthy,
      "x-content-type-options": "sniff",
    })).resolves.toBe(false);
  });
});
