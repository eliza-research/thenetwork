import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("eng-hash-regexp", () => {
  test("eng-hash-regexp", () => {
    expect(stableStringify(/abc/i)).not.toBe(stableStringify({}));
    expect(stableStringify({ re: /abc/ })).not.toBe(stableStringify({ re: /xyz/ }));
    expect(stableStringify({ a: 1 })).toBe(stableStringify({ a: 1 }));
  });
});
