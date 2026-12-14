import { describe, expect, test } from "vitest";
import { APP_TO_DOMAIN, BRAND_DEFAULT_DOMAINS, DOMAIN_LABELS, DOMAIN_TO_APP } from "../src/types.ts";

describe("core-domain-maps-frozen", () => {
  test("core-domain-maps-frozen", () => {
    expect(Object.isFrozen(DOMAIN_LABELS)).toBe(true); expect(Object.isFrozen(DOMAIN_TO_APP)).toBe(true); expect(Object.isFrozen(APP_TO_DOMAIN)).toBe(true); expect(Object.isFrozen(BRAND_DEFAULT_DOMAINS)).toBe(true); expect(Object.isFrozen(BRAND_DEFAULT_DOMAINS.ntwrk)).toBe(true);
    expect(DOMAIN_TO_APP.dating).toBe("slop"); expect(APP_TO_DOMAIN.ntwrk).toBeNull();
  });
});
