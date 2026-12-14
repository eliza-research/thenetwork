import { describe, expect, test } from "vitest";
import { isAllowedMediaUrl } from "../src/blooio/webhook.ts";

describe("blooio-media-allowlist-exact-host", () => {
  test("blooio-media-allowlist-exact-host", () => {
    expect(isAllowedMediaUrl("https://evil.blooio.com/x.jpg")).toBe(false); expect(isAllowedMediaUrl("https://media.blooio.com.evil.example/x.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https://media.blooio.com/x.jpg")).toBe(true); expect(isAllowedMediaUrl("https://blooio.com/x.jpg")).toBe(true);
  });
});
