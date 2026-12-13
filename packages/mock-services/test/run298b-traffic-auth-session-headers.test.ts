import { describe, expect, it } from "vitest";
import { sanitizeHeaders, sanitizeValue } from "../src/traffic.ts";

describe("traffic log auth/session header redaction", () => {
  it("redacts proxy-authorization, x-auth, session-id and csrf headers", () => {
    const headers = sanitizeHeaders(new Headers({
      "proxy-authorization": "Basic plainvalue1",
      "x-auth": "plainvalue2",
      "x-session-id": "plainvalue3",
      "session-id": "plainvalue4",
      "x-csrf": "plainvalue5",
      "content-type": "application/json",
    }));
    expect(headers["proxy-authorization"]).toBe("[redacted]");
    expect(headers["x-auth"]).toBe("[redacted]");
    expect(headers["x-session-id"]).toBe("[redacted]");
    expect(headers["session-id"]).toBe("[redacted]");
    expect(headers["x-csrf"]).toBe("[redacted]");
    expect(headers["content-type"]).toBe("application/json");
  });
  it("redacts the same keys in summaries", () => {
    const out = sanitizeValue({ auth: "plainvalue1", csrf: "plainvalue2", note: "keep me" }) as Record<string, unknown>;
    expect(out.auth).toBe("[redacted]");
    expect(out.csrf).toBe("[redacted]");
    expect(out.note).toBe("keep me");
  });
});
