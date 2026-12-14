import { describe, expect, test } from "vitest";
import { PAGES_SITES, PRODUCTION_BUCKETS, PRODUCTION_DOMAINS, PRODUCTION_PROJECT_NAMES } from "./alchemy-sites.ts";

describe("production projects/domains/buckets/sites", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PRODUCTION_PROJECT_NAMES)).toBe(true);
    expect(Object.isFrozen(PRODUCTION_DOMAINS)).toBe(true);
    expect(Object.isFrozen(PRODUCTION_BUCKETS)).toBe(true);
    expect(Object.isFrozen(PAGES_SITES)).toBe(true);
    expect(Object.isFrozen(PAGES_SITES[0])).toBe(true);
  });
});
