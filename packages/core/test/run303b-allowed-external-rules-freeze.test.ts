import { describe, expect, test } from "vitest";
import { ALLOWED_EXTERNAL_HOSTS, ALLOWED_EXTERNAL_RULES } from "../src/externalRecs.ts";

describe("allowed external rules freeze", () => {
  test("the rules, entries and hosts are frozen", () => {
    expect(Object.isFrozen(ALLOWED_EXTERNAL_RULES)).toBe(true);
    expect(Object.isFrozen(ALLOWED_EXTERNAL_RULES[0])).toBe(true);
    expect(Object.isFrozen(ALLOWED_EXTERNAL_HOSTS)).toBe(true);
    expect(() => (ALLOWED_EXTERNAL_RULES as unknown[]).push({ host: /evil/ })).toThrow();
    expect(ALLOWED_EXTERNAL_HOSTS.length).toBe(ALLOWED_EXTERNAL_RULES.length);
  });
});
