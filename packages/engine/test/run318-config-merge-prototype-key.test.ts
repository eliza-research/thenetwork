import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";

describe("config-merge-prototype-key", () => {
  test("config-merge-prototype-key", () => {
    const cfg = resolveConfig(JSON.parse('{"__proto__":{"polluted":1}}') as never);
    expect((cfg as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(cfg)).toBe(Object.prototype);
    expect(resolveConfig({ exploration: { rate: 0 } }).exploration.rate).toBe(0);
  });
});
