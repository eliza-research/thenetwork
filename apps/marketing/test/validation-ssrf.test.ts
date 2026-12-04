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
    // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215) is not globally
    // reachable, so every address under it is rejected — including the
    // non-/96 RFC 6052 layouts, where the embedded IPv4 is not in the
    // last 32 bits, and a public IPv4 embedded in the prefix.
    "https://[64:ff9b:1::a9fe:a9fe]/",
    "https://[64:ff9b:1::169.254.169.254]/",
    "https://[64:ff9b:1:0:0:0:a9fe:a9fe]/",
    "https://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/",
    "https://[64:ff9b:1::c0a8:0101]/",
    "https://[64:ff9b:1::0a00:0001]/",
    "https://[64:ff9b:1::0808:0808]/",
    "https://[64:ff9b:1:0:7f:0:100:0]/",
    "https://[64:ff9b:1:0:a:0:100:0]/",
    "https://[64:ff9b:1:7f00:0:100:808:808]/",
    "https://[64:ff9b:1:808:808::]/",
  ])("rejects SSRF bypass URL %s", (url) => {
    expect(() => validatePublicHttpsUrl(url, "url")).toThrow(/cannot target localhost or private/);
  });

  test("accepts valid public HTTPS URLs", () => {
    expect(validatePublicHttpsUrl("https://example.com/video", "url")).toBe(
      "https://example.com/video",
    );
    // A prefix outside 64:ff9b:1::/48 stays accepted (the /48 is rejected
    // in full, but 64:ff9b:10:: is a different prefix).
    expect(validatePublicHttpsUrl("https://[64:ff9b:10::]/", "url")).toBe(
      "https://[64:ff9b:10::]/",
    );
  });
});
