import { describe, expect, test } from "vitest";
import { sanitizeHeaders } from "../src/traffic.ts";

describe("sanitizeHeaders secret keys", () => {
  test("proxy authorization and signature headers are redacted", () => {
    const out = sanitizeHeaders(new Headers({
      "proxy-authorization": "Basic dXNlcjpwYXNz",
      "x-signature": "sig-value",
      "x-webhook-signature": "hook-value",
      authorization: "Bearer token-value",
    }));
    expect(out["proxy-authorization"]).toBe("[redacted]");
    expect(out["x-signature"]).toBe("[redacted]");
    expect(out["x-webhook-signature"]).toBe("[redacted]");
    expect(out["authorization"]).toBe("[redacted]");
  });
  test("ordinary headers stay readable", () => {
    const out = sanitizeHeaders(new Headers({ "x-request-id": "req-1", "content-type": "application/json" }));
    expect(out["x-request-id"]).toBe("req-1");
    expect(out["content-type"]).toBe("application/json");
  });
});
