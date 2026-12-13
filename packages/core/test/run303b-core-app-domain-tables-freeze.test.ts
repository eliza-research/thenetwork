import { describe, expect, test } from "vitest";
import { APP_IDS, APP_TO_DOMAIN, BRAND_DEFAULT_DOMAINS, DEFAULT_MEMBER_WORK_MODES, DOMAIN_IDS, DOMAIN_LABELS, DOMAIN_TO_APP, isAppId, isDomainId } from "../src/types.ts";

describe("app/domain tables freeze", () => {
  test("the id lists, maps and defaults are frozen", () => {
    for (const table of [DEFAULT_MEMBER_WORK_MODES, APP_IDS, DOMAIN_IDS, DOMAIN_LABELS, DOMAIN_TO_APP, APP_TO_DOMAIN, BRAND_DEFAULT_DOMAINS, BRAND_DEFAULT_DOMAINS.ntwrk]) {
      expect(Object.isFrozen(table)).toBe(true);
    }
    expect(() => (APP_IDS as unknown as string[]).push("evil")).toThrow();
    expect(() => (DOMAIN_TO_APP as Record<string, string>).dating = "peon").toThrow();
    expect(isAppId("slop")).toBe(true);
    expect(isAppId("evil")).toBe(false);
    expect(isDomainId("dating")).toBe(true);
    expect(DOMAIN_TO_APP.dating).toBe("slop");
  });
});
