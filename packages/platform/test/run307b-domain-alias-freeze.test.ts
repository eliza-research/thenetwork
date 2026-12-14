import { describe, expect, test } from "vitest";
import { DEV_HOST_MAP, DOMAIN_ALIAS_PATTERNS, PAGES_PROJECT } from "../src/apps.ts";

describe("domain alias/pages/dev hosts", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DOMAIN_ALIAS_PATTERNS)).toBe(true);
    expect(Object.isFrozen(PAGES_PROJECT)).toBe(true);
    expect(Object.isFrozen(DEV_HOST_MAP)).toBe(true);
  });
});
