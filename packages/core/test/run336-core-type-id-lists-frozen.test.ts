import { describe, expect, test } from "vitest";
import { APP_IDS, DOMAIN_IDS, LAUNCH_CITIES } from "../src/types.ts";

describe("core-type-id-lists-frozen", () => {
  test("core-type-id-lists-frozen", () => {
    expect(Object.isFrozen(LAUNCH_CITIES)).toBe(true); expect(Object.isFrozen(APP_IDS)).toBe(true); expect(Object.isFrozen(DOMAIN_IDS)).toBe(true);
    expect(LAUNCH_CITIES).toContain("nyc"); expect(APP_IDS).toContain("ntwrk"); expect(DOMAIN_IDS).toContain("dating");
  });
});
