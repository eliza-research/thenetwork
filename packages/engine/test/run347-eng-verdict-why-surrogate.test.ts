import { describe, expect, test } from "vitest";
import { parseVerdict } from "../src/judge.ts";

describe("eng-verdict-why-surrogate", () => {
  test("eng-verdict-why-surrogate", () => {
    const raw = { reasoning: "r", verdict: "yes", dealbreaker: false, fit: 5, mutual_value: 5, capacity_realism: 5, timing: 5, match_probability: 0.9, why: { a: "x".repeat(399) + "\u{1F600}" + "y" } };
    const v = parseVerdict(raw, { a: "m1" } as never);
    expect([...v.why.m1!].length).toBe(400); expect(v.why.m1!.endsWith("\u{1F600}")).toBe(true);
    const flag = parseVerdict({ ...raw, why: { a: "x".repeat(399) + "\u{1F1FA}\u{1F1F8}" + "y" } }, { a: "m1" } as never);
    expect(flag.why.m1!.endsWith("\u{1F1FA}\u{1F1F8}")).toBe(true);
    const accent = parseVerdict({ ...raw, why: { a: "x".repeat(399) + "e\u0301" + "y" } }, { a: "m1" } as never);
    expect(accent.why.m1!.endsWith("e\u0301")).toBe(true);
  });
});
