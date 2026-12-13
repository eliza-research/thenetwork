import { describe, expect, it } from "vitest";
import { itemValue } from "../src/attention.ts";
const item = (patch: Record<string, unknown>) => ({
  kind: "intro_probe", category: "social", enjoy: 0.8, accept: 0.5,
  urgency: { expiresAt: 0 }, ...patch,
}) as never;
describe("itemValue readings", () => {
  it("stays finite and non-negative", () => {
    expect(itemValue(item({ accept: Number.NaN }), { categoryWeight: {} })).toBe(0);
    expect(itemValue(item({ enjoy: Number.POSITIVE_INFINITY }), { categoryWeight: {} })).toBe(0);
    expect(itemValue(item({}), { categoryWeight: { social: -2 } as never })).toBe(0);
    expect(itemValue(item({}), { categoryWeight: {} })).toBeGreaterThan(0);
  });
});
