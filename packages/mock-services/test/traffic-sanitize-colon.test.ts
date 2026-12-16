import { describe, expect, it } from "vitest";
import { sanitizeValue } from "../src/traffic.ts";

describe("traffic log secret redaction in strings", () => {
  it("redacts a secret written with a colon, as in JSON or a header line", () => {
    expect(sanitizeValue('{"password": "hunter2secret"}')).toBe('{"password": "[redacted]"}');
    expect(sanitizeValue("password: hunter2secret")).toBe("password: [redacted]");
    expect(sanitizeValue("x-api-key: abc123xyz")).toBe("x-api-key: [redacted]");
  });

  it("still redacts the equals form and keeps ordinary text", () => {
    expect(sanitizeValue("api_key=abc123xyz&x=1")).toBe("api_key=[redacted]&x=1");
    expect(sanitizeValue("note: keep me")).toBe("note: keep me");
  });
});
