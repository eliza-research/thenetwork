import { describe, expect, test } from "vitest";
import { MEDIA_HOST_ALLOWLIST, isAllowedMediaUrl } from "../src/blooio/webhook.ts";

describe("bloo-media-allowlist-frozen", () => {
  test("bloo-media-allowlist-frozen", () => {
    expect(Object.isFrozen(MEDIA_HOST_ALLOWLIST)).toBe(true);
    expect(isAllowedMediaUrl("https://media.blooio.com/a.jpg")).toBe(true);
    expect(isAllowedMediaUrl("https://evil.example/a.jpg")).toBe(false);
  });
});
