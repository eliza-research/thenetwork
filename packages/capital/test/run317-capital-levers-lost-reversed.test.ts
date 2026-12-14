import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("capital-levers-lost-reversed", () => {
  test("capital-levers-lost-reversed", () => {
    const e = (id: string, category: string, reverses?: string) => ({ id, t: 1000, category, provenance: { reverses } }) as never;
    expect(vouchCapacity([e("1", "vouch_stake"), e("2", "clawback", "1")], 2000)).toBe(vouchCapacity([], 2000));
  });
});
