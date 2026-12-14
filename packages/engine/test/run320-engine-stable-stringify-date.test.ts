import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("engine-stable-stringify-date", () => {
  test("engine-stable-stringify-date", () => {
    expect(stableStringify(new Date(0))).not.toBe(stableStringify({}));
    expect(stableStringify(new Date(0))).not.toBe(stableStringify(new Date(1000)));
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }));
  });
});
