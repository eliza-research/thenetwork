import { describe, expect, test } from "vitest";
import { validatePublicHttpsUrl } from "../src/validation.ts";

describe("validatePublicHttpsUrl SSRF hardening", () => {
  test.each([
    "https://localhost./secret",
    "https://sub.localhost./secret",
    "https://metadata.google.internal./computeMetadata/v1/",
    "https://service.local./admin",
    "https://intranet./",
    "https://[::127.0.0.1]/",
    "https://[::169.254.169.254]/latest/meta-data/",
    "https://[64:ff9b::169.254.169.254]/",
  ])("rejects SSRF bypass URL %s", (url) => {
    expect(() => validatePublicHttpsUrl(url, "url")).toThrow(/cannot target localhost or private/);
  });

  test("accepts valid public HTTPS URLs", () => {
    expect(validatePublicHttpsUrl("https://example.com/video", "url")).toBe(
      "https://example.com/video",
    );
  });
});
