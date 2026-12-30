import { describe, expect, test } from "vitest";
import {
  ATTRIBUTION_COOKIE_NAME,
  decodeCompactRefTag,
  encodeAttributionCookieValue,
  encodeCompactRefTag,
  parseAttributionCookieHeader,
} from "../src/attribution-tag.ts";

describe("platform/attribution-tag hardening", () => {
  test("blocks phone-number PII disguised with underscore, slash, or colon separators", () => {
    for (const phoneLike of ["415_555_0199", "415/555/0199", "415:555:0199", "1_415_555-0199"]) {
      expect(encodeCompactRefTag({ ref: phoneLike })).toBeUndefined();
      expect(decodeCompactRefTag(phoneLike)).toBeUndefined();
      expect(decodeCompactRefTag(`r=${phoneLike}`)).toBeUndefined();
    }
    // Non-PII date-stamped campaign tokens remain valid
    expect(encodeCompactRefTag({ ref: "nyc-2026-12-22" })).toBe("nyc-2026-12-22");
  });

  test("falls back to qrBatch when qrCode is empty or unsafe and guards non-string inputs", () => {
    expect(encodeCompactRefTag({ qrCode: "user@example.com", qrBatch: "nyc-qr-01" })).toBe("nyc-qr-01");
    expect(encodeCompactRefTag({ qrCode: "   ", qrBatch: "nyc-qr-02" })).toBe("nyc-qr-02");
    expect(decodeCompactRefTag(null as unknown as string)).toBeUndefined();
  });

  test("continues scanning duplicate tn_attr cookies when an earlier one is malformed", () => {
    const good = encodeAttributionCookieValue({ ref: "nyc-vid-a", utmSource: "tiktok" })!;
    const header = `${ATTRIBUTION_COOKIE_NAME}=%E0%A4%A; ${ATTRIBUTION_COOKIE_NAME}=${good}`;
    expect(parseAttributionCookieHeader(header)).toMatchObject({
      ref: "nyc-vid-a",
      utmSource: "tiktok",
    });

    const overlongThenGood = `${ATTRIBUTION_COOKIE_NAME}=${"a".repeat(2000)}; ${ATTRIBUTION_COOKIE_NAME}=${good}`;
    expect(parseAttributionCookieHeader(overlongThenGood)).toMatchObject({
      ref: "nyc-vid-a",
      utmSource: "tiktok",
    });
  });
});
