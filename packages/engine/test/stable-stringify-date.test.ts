import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";
describe("stableStringify", () => {
  test("different dates hash differently and a bigint does not throw", () => {
    expect(stableStringify({ at: new Date(0) })).not.toBe(stableStringify({ at: new Date(1000) }));
    expect(stableStringify({ n: 10n })).toContain("10");
    expect(stableStringify({ n: 10n })).not.toBe(stableStringify({ n: 10 }));
  });
});
