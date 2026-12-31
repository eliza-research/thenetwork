import { describe, expect, test } from "vitest";
import { resolveCompositeCacheMax } from "../src/external-recs/composite.ts";

describe("resolveCompositeCacheMax", () => {
  test("a non-finite capacity is the default bound, never unbounded", () => {
    expect(resolveCompositeCacheMax(Number.NaN)).toBe(256);
    expect(resolveCompositeCacheMax(Number.POSITIVE_INFINITY)).toBe(256);
    expect(resolveCompositeCacheMax(undefined)).toBe(256);
  });

  test("a finite capacity keeps the floor of 16 and whole entries", () => {
    expect(resolveCompositeCacheMax(4)).toBe(16);
    expect(resolveCompositeCacheMax(64.9)).toBe(64);
    expect(resolveCompositeCacheMax(512)).toBe(512);
  });
});
