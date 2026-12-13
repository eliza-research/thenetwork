import { describe, expect, test } from "vitest";
import { MEDIA_HOST_ALLOWLIST, isAllowedMediaUrl } from "../src/blooio/webhook.ts";

describe("media host allowlist is frozen", () => {
  test("pushing a host through the export does not widen the allowlist", () => {
    expect(Object.isFrozen(MEDIA_HOST_ALLOWLIST)).toBe(true);
    try { (MEDIA_HOST_ALLOWLIST as string[]).push("evil.example"); } catch { /* frozen */ }
    expect(isAllowedMediaUrl("https://evil.example/a.jpg", {})).toBe(false);
    expect(isAllowedMediaUrl("https://media.blooio.com/a.jpg", {})).toBe(true);
  });
});
