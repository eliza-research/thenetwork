import { describe, expect, test } from "vitest";
import { keyedHash } from "../src/phone.ts";

describe("plat-keyed-hash-blank-key", () => {
  test("plat-keyed-hash-blank-key", () => {
    expect(() => keyedHash("", "value")).toThrow(RangeError); expect(() => keyedHash("secret", " ")).toThrow(RangeError);
    expect(keyedHash("secret", "value")).toMatch(/^[a-f0-9]{64}$/);
  });
});
