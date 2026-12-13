import { describe, expect, test } from "vitest";
import { sanitizeValue } from "../src/traffic.ts";
describe("traffic sanitiser colon secrets", () => {
  test("JSON and header-style secrets are redacted", () => {
    const out = sanitizeValue('{"api_key": "sk-live-123", "password": "hunter2", "note": "meet at 5"} authorization: abc123') as string;
    expect(out).not.toContain("sk-live-123");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("abc123");
    expect(out).toContain("meet at 5");
  });
});
