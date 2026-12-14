import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("eng-hash-undefined-element", () => {
  test("eng-hash-undefined-element", () => {
    expect(stableStringify([undefined])).not.toBe(stableStringify([null])); expect(stableStringify(undefined)).not.toBe(stableStringify(null));
    expect(stableStringify(["a", null, 1])).toBe(stableStringify(["a", null, 1]));
  });
});
