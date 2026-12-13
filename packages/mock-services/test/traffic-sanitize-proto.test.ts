import { describe, expect, it } from "vitest";
import { sanitizeValue } from "../src/traffic.ts";
describe("sanitizeValue __proto__", () => {
  it("keeps the field as an own property", () => {
    const out = sanitizeValue(JSON.parse('{"__proto__":{"x":1},"a":2}')) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(out.a).toBe(2);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
