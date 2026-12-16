import { describe, expect, it } from "vitest";
import { sanitizeHeaders } from "../src/traffic.ts";

describe("traffic log header credential shapes", () => {
  it("strips a Bearer credential from a header whose name is not secret-shaped", () => {
    const headers = sanitizeHeaders(new Headers({
      "x-custom-auth": "Bearer abc.def.ghi",
      "x-session-note": "Basic dXNlcjpwYXNz",
      referer: "https://example.test/callback?token=abc123&next=/home",
      "content-type": "application/json",
    }));
    expect(headers["x-custom-auth"]).toBe("Bearer [redacted]");
    expect(headers["x-session-note"]).toBe("Basic [redacted]");
    expect(headers.referer).not.toContain("abc123");
    expect(headers["content-type"]).toBe("application/json");
  });
});
