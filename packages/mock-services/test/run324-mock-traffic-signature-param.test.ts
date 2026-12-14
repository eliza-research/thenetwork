import { describe, expect, test } from "vitest";
import { sanitizeValue } from "../src/traffic.ts";

describe("mock-traffic-signature-param", () => {
  test("mock-traffic-signature-param", () => {
    expect(String(sanitizeValue("https://hooks.example/cb?signature=abc123&ok=1"))).not.toContain("abc123");
    expect(String(sanitizeValue("https://hooks.example/cb?auth=abc123"))).not.toContain("abc123");
    expect(String(sanitizeValue("https://hooks.example/cb?ok=1"))).toContain("ok=1");
  });
});
