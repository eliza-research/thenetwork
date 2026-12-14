import { describe, expect, test } from "vitest";
import { stableJsonStringify } from "../src/http-helpers.ts";

describe("mock-stable-json-array-undefined", () => {
  test("mock-stable-json-array-undefined", () => {
    expect(stableJsonStringify([undefined, 1])).toBe("[null,1]");
    expect(stableJsonStringify({ b: 1, a: 2 })).toBe("{\"a\":2,\"b\":1}");
  });
});
