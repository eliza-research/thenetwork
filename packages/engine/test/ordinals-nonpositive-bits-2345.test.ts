import { describe, expect, test } from "vitest";
import { ordinals } from "../src/match/buckets.ts";

describe("ordinals", () => {
  test("a negative bitmap yields nothing instead of looping on its sign", () => {
    expect([...ordinals(-1n)]).toEqual([]);
    expect([...ordinals(0n)]).toEqual([]);
  });

  test("a positive bitmap still yields its set bits in order", () => {
    expect([...ordinals(0b1010n)]).toEqual([1, 3]);
    expect([...ordinals((1n << 40n) | 1n)]).toEqual([0, 40]);
  });
});
