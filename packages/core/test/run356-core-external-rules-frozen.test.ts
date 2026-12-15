import { describe, expect, test } from "vitest";
import { ALLOWED_EXTERNAL_HOSTS, ALLOWED_EXTERNAL_RULES } from "../src/externalRecs.ts";

describe("core-external-rules-frozen", () => {
  test("core-external-rules-frozen", () => {
    { expect(Object.isFrozen(ALLOWED_EXTERNAL_RULES)).toBe(true); expect(Object.isFrozen(ALLOWED_EXTERNAL_HOSTS)).toBe(true); }
    { expect(ALLOWED_EXTERNAL_RULES.length).toBeGreaterThan(10); expect(ALLOWED_EXTERNAL_HOSTS.length).toBe(ALLOWED_EXTERNAL_RULES.length); }
  });
});
