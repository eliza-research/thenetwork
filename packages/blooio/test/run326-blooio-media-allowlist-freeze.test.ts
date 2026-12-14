import { describe, expect, test } from "vitest";
import { isAllowedMediaUrl, MEDIA_HOST_ALLOWLIST } from "../src/blooio/webhook.ts";

describe("blooio-media-allowlist-freeze", () => {
  test("blooio-media-allowlist-freeze", () => {
    expect(() => (MEDIA_HOST_ALLOWLIST as string[]).push("evil.example")).toThrow(); expect(isAllowedMediaUrl("https://cdn.evil.example/x.png", {})).toBe(false);
    expect(isAllowedMediaUrl("https://media.blooio.com/x.png", {})).toBe(true); expect(Object.isFrozen(MEDIA_HOST_ALLOWLIST)).toBe(true);
  });
});
