import { describe, expect, it } from "vitest";
import { digest } from "./gate.ts";

describe("sim gate digest", () => {
  it("does not change when object keys are reordered, at any depth", () => {
    expect(digest({ a: 1, b: { c: 2, d: [3, { e: 4, f: 5 }] } }))
      .toBe(digest({ b: { d: [3, { f: 5, e: 4 }], c: 2 }, a: 1 }));
  });

  it("still changes when a value or an array order changes", () => {
    expect(digest({ a: 1 })).not.toBe(digest({ a: 2 }));
    expect(digest([1, 2])).not.toBe(digest([2, 1]));
  });

  it("treats undefined like JSON: omitted in objects, null in arrays", () => {
    expect(digest({ a: 1, b: undefined })).toBe(digest({ a: 1 }));
    expect(digest([undefined])).toBe(digest([null]));
  });
});
