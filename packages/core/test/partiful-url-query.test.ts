import { describe, expect, test } from "vitest";
import { attachPartifulUrl, type PartifulEventKit } from "../src/externalEvents.ts";

const kit = { partifulUrl: undefined } as unknown as PartifulEventKit;

describe("attachPartifulUrl shared-link spellings", () => {
  test("query string, trailing slash and uppercase host are accepted", () => {
    const shared = attachPartifulUrl(kit, "https://partiful.com/e/AbC123?utm_source=share");
    expect(shared).toMatchObject({ ok: true, kit: { tracking: { partifulUrl: "https://partiful.com/e/AbC123" } } });
    expect(attachPartifulUrl(kit, "https://partiful.com/e/AbC123/").ok).toBe(true);
    expect(attachPartifulUrl(kit, "https://Partiful.com/e/AbC123").ok).toBe(true);
  });

  test("lookalike and insecure links stay rejected", () => {
    expect(attachPartifulUrl(kit, "http://partiful.com/e/AbC123").ok).toBe(false);
    expect(attachPartifulUrl(kit, "https://partiful.com.evil.com/e/AbC123").ok).toBe(false);
    expect(attachPartifulUrl(kit, "https://user@partiful.com/e/AbC123").ok).toBe(false);
  });
});
