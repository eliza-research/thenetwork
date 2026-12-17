import { describe, expect, it } from "vitest";
import { fenceUntrusted } from "../src/fence.ts";

describe("fenceUntrusted label whitespace", () => {
  it("a whitespace-only label falls back to 'text' like an empty one", () => {
    expect(fenceUntrusted("hello", "   ")).toMatch(/^<<<UNTRUSTED text [0-9a-f]{16}>>>/);
    expect(fenceUntrusted("hello", "")).toMatch(/^<<<UNTRUSTED text [0-9a-f]{16}>>>/);
  });
  it("a padded label is trimmed and collapsed", () => {
    expect(fenceUntrusted("hello", "  member   message ")).toMatch(/^<<<UNTRUSTED member message [0-9a-f]{16}>>>/);
    expect(fenceUntrusted("hello", "message")).toMatch(/^<<<UNTRUSTED message [0-9a-f]{16}>>>/);
  });
});
