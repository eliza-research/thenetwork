import { describe, expect, test } from "vitest";
import { isAllowedMediaUrl } from "../src/blooio/webhook.ts";

describe("isAllowedMediaUrl trailing-dot host", () => {
  test("a trailing dot does not hide an allowlisted media host", () => {
    expect(isAllowedMediaUrl("https://media.blooio.com./attachments/a.jpg")).toBe(true);
    expect(isAllowedMediaUrl("https://cdn.media.blooio.com./attachments/a.jpg")).toBe(true);
  });

  test("lookalike hosts stay rejected", () => {
    expect(isAllowedMediaUrl("https://evilblooio.com./a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https://media.blooio.com.evil.com/a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https://media.blooio.com.:8443/a.jpg")).toBe(false);
  });
});
