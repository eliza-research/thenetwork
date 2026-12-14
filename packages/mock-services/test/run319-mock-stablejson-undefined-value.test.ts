import { describe, expect, test } from "vitest";
import { stableJsonStringify } from "../src/http-helpers.ts";

describe("mock-stablejson-undefined-value", () => {
  test("mock-stablejson-undefined-value", () => {
    expect(stableJsonStringify({ a: undefined, b: 1 })).toBe("{\"b\":1}");
    expect(() => JSON.parse(stableJsonStringify({ a: undefined }))).not.toThrow();
  });
});
