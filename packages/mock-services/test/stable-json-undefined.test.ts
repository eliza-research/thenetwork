import { describe, expect, test } from "vitest";
import { stableJsonStringify } from "../src/http-helpers.ts";

describe("stableJsonStringify", () => {
  test("undefined and Date values serialise the way JSON.stringify serialises them", () => {
    expect(stableJsonStringify({ b: 1, a: undefined })).toBe('{"b":1}');
    expect(stableJsonStringify([undefined, 1])).toBe("[null,1]");
    expect(stableJsonStringify({ at: new Date("2026-12-14T00:00:00.000Z") })).toBe(
      '{"at":"2026-12-14T00:00:00.000Z"}',
    );
    expect(stableJsonStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(JSON.parse(stableJsonStringify({ a: undefined, list: [undefined] }))).toEqual({ list: [null] });
    expect(stableJsonStringify({ toJSON: 1 })).toBe('{"toJSON":1}');
    expect(stableJsonStringify({ a: { toJSON: () => undefined }, b: 1 })).toBe('{"b":1}');
    expect(stableJsonStringify({ a: [{ toJSON: () => undefined }] })).toBe('{"a":[null]}');
  });
});
