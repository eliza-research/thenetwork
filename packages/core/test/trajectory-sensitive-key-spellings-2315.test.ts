import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/pii.ts";

describe("scrubTrajectoryValue keys", () => {
  test("sensitive keys are redacted under their hyphenated and underscored spellings", () => {
    const out = scrubTrajectoryValue({ "api-key": "abc", phone_number: "+12125550171", "email-address": "rae@example.com", note: "hi" }).value as Record<string, unknown>;
    expect(out["api-key"]).toBe("[redacted]");
    expect(out.phone_number).toBe("[redacted]");
    expect(out["email-address"]).toBe("[redacted]");
    expect(out.note).toBe("hi");
  });
  test("a __proto__ key is kept as data, not swallowed as the prototype", () => {
    const input = JSON.parse('{"__proto__":{"polluted":true},"note":"hi"}') as Record<string, unknown>;
    const out = scrubTrajectoryValue(input).value as Record<string, unknown>;
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(out["__proto__"]).toEqual({ polluted: true });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
