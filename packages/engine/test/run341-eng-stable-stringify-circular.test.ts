import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("eng-stable-stringify-circular", () => {
  test("eng-stable-stringify-circular", () => {
    const a: Record<string, unknown> = { name: "a" }; a.self = a;
    expect(stableStringify(a)).toBe("{\"name\":\"a\",\"self\":#circular}");
    const shared = { x: 1 }; expect(stableStringify({ a: shared, b: shared })).toBe("{\"a\":{\"x\":1},\"b\":{\"x\":1}}");
    expect(stableStringify({ s: Symbol("s") })).not.toBe(stableStringify({ s: null }));
    expect(stableStringify({ s: Symbol("s") })).not.toBe(stableStringify({ s: Symbol("t") }));
    expect(stableStringify({ n: 10n })).toBe("{\"n\":#bigint:10}");
    expect(stableStringify({ b: 2, a: 1 })).toBe("{\"a\":1,\"b\":2}");
    expect(stableStringify({ a: Symbol('1,"b":2') })).not.toBe(stableStringify({ a: Symbol("1"), b: 2 }));
  });
});
