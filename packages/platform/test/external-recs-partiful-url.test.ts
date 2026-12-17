import { describe, expect, test } from "vitest";
import { normalizeVerifiedPartifulUrl } from "../src/external-recs/events.ts";

describe("normalizeVerifiedPartifulUrl shared-link parameters", () => {
  test("a tracking query or fragment still names the same event", () => {
    expect(
      normalizeVerifiedPartifulUrl("https://partiful.com/e/abcDEF1234?utm_source=share"),
    ).toBe("https://partiful.com/e/abcDEF1234");
    expect(
      normalizeVerifiedPartifulUrl("https://www.partiful.com/e/abcDEF1234/#rsvp"),
    ).toBe("https://partiful.com/e/abcDEF1234");
  });

  test("host casing is accepted, other hosts and paths stay rejected", () => {
    expect(normalizeVerifiedPartifulUrl("https://WWW.PARTIFUL.COM/e/abcDEF1234")).toBe(
      "https://partiful.com/e/abcDEF1234",
    );
    expect(normalizeVerifiedPartifulUrl("https://evil.example/e/abcDEF1234?x=1")).toBeNull();
    expect(normalizeVerifiedPartifulUrl("https://partiful.com/e/abcDEF1234/extra")).toBeNull();
  });
});
