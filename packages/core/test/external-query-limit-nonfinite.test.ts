import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";

const query = (limit?: number) => buildSanitizedExternalQuery({
  city: "nyc", domain: "business", kind: "ExtJobOrGig", candidateTags: [], isMinor: false, limit,
});

describe("buildSanitizedExternalQuery limit", () => {
  test("a non-finite limit reads as the default instead of poisoning the query", () => {
    for (const limit of [NaN, Infinity, -Infinity]) {
      const res = query(limit);
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.query.limit).toBe(5);
    }
  });

  test("plain limits clamp and round as before", () => {
    const limitOf = (limit?: number) => {
      const res = query(limit);
      return res.ok ? res.query.limit : -1;
    };
    expect(limitOf(undefined)).toBe(5);
    expect(limitOf(0)).toBe(1);
    expect(limitOf(-3)).toBe(1);
    expect(limitOf(100)).toBe(20);
    expect(limitOf(7.6)).toBe(8);
    expect(limitOf(3)).toBe(3);
  });
});
