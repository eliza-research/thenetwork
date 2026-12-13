import { describe, expect, test } from "vitest";
import { stableJsonStringify } from "../src/http-helpers.ts";
describe("stableJsonStringify undefined values", () => {
  test("emits valid JSON matching JSON.stringify semantics", () => {
    expect(stableJsonStringify({ b: 1, a: undefined })).toBe('{"b":1}');
    expect(stableJsonStringify([undefined, 1])).toBe("[null,1]");
    expect(JSON.parse(stableJsonStringify({ a: { c: undefined, d: 2 } }))).toEqual({ a: { d: 2 } });
  });
});
