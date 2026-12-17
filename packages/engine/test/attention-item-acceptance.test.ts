import { describe, expect, test } from "vitest";
import { itemAcceptance } from "../src/attention.ts";
import type { MemberId } from "@thenetwork/core";

const a = "a" as MemberId;
const b = "b" as MemberId;
const pair = (acceptance: Record<string, number>) => ({ participants: [a, b], acceptance });

describe("itemAcceptance probability bounds", () => {
  test("estimates above 1 clamp instead of multiplying past 1", () => {
    expect(itemAcceptance(pair({ a: 2, b: 2 }), a, "first")).toBe(1);
    expect(itemAcceptance(pair({ a: 2 }), a, "partner")).toBe(1);
  });
  test("negative estimates clamp to 0", () => {
    expect(itemAcceptance(pair({ a: -0.5, b: 0.5 }), a, "first")).toBe(0);
  });
  test("a NaN estimate falls back to the prior", () => {
    expect(itemAcceptance(pair({ a: NaN, b: 0.5 }), a, "first")).toBeCloseTo(0.225, 10);
  });
  test("in-range estimates are unchanged", () => {
    expect(itemAcceptance(pair({ a: 0.5, b: 0.4 }), a, "first")).toBeCloseTo(0.2, 10);
  });
});
