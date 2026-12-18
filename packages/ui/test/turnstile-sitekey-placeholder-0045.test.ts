import { describe, expect, test } from "vitest";
import { turnstileSiteKey } from "../src/api/turnstile.ts";

const docWith = (content: string | null) =>
  ({ querySelector: () => (content === null ? null : { content }) }) as unknown as Document;

describe("turnstileSiteKey", () => {
  test("a placeholder or whitespace-carrying value reads as no security check", () => {
    expect(turnstileSiteKey(docWith("{{TURNSTILE_SITE_KEY}}"))).toBe("");
    expect(turnstileSiteKey(docWith("key-{{env}}"))).toBe("");
    expect(turnstileSiteKey(docWith("two words"))).toBe("");
    expect(turnstileSiteKey(docWith("  "))).toBe("");
    expect(turnstileSiteKey(docWith(null))).toBe("");
  });

  test("a plain key still reads back, trimmed", () => {
    expect(turnstileSiteKey(docWith(" 0x4AAAAAAA "))).toBe("0x4AAAAAAA");
  });
});
