import { describe, expect, test } from "vitest";
import { stableJsonStringify } from "../src/http-helpers.ts";

describe("mock-stablejson-bigint", () => {
  test("mock-stablejson-bigint", () => {
    expect(stableJsonStringify({ n: 10n })).toBe('{"n":"10"}');
    expect(stableJsonStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});
