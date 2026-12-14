import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("eng-hash-negative-zero", () => {
  test("eng-hash-negative-zero", () => {
    expect(stableStringify(-0)).not.toBe(stableStringify(0)); expect(stableStringify({ x: -0 })).not.toBe(stableStringify({ x: 0 }));
    expect(stableStringify(0)).toBe("0"); expect(stableStringify({ x: 1 })).toBe(stableStringify({ x: 1 }));
  });
});
