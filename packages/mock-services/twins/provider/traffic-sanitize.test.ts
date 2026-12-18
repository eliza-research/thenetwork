import { describe, expect, it } from "vitest";
import { sanitizeHeaders, sanitizeValue } from "@vibestack/thenetwork/traffic.ts";

describe("traffic log secret redaction", () => {
  it("redacts api-key header spellings, not only x-api-key", () => {
    const headers = sanitizeHeaders(new Headers({
      "api-key": "aGVsbG8td29ybGQtdGhpcy1pcw==",
      "x-goog-api-key": "dGhpc2lzYXBsYWlua2V5dmFsdWU=",
      "x-api-key": "c2VjcmV0a2V5dmFsdWVmb3J0ZXN0",
      "content-type": "application/json",
    }));
    expect(headers["api-key"]).toBe("[redacted]");
    expect(headers["x-goog-api-key"]).toBe("[redacted]");
    expect(headers["x-api-key"]).toBe("[redacted]");
    expect(headers["content-type"]).toBe("application/json");
  });

  it("redacts hyphenated secret keys in summaries", () => {
    const out = sanitizeValue({
      headers: { "api-key": "aGVsbG8td29ybGQtdGhpcy1pcw==" },
      "private-key": "-----BEGIN PRIVATE KEY-----abc",
      note: "keep me",
    }) as Record<string, unknown>;
    expect((out.headers as Record<string, unknown>)["api-key"]).toBe("[redacted]");
    expect(out["private-key"]).toBe("[redacted]");
    expect(out.note).toBe("keep me");
  });
});
