import { expect, test } from "vitest";
import { parseMemberBudgetCents } from "../service/fallback.ts";

// Spec: spec/externalFallback.md, "Story: Keep cold-start members engaged
// without leaking privacy or exposing minors" / "Fallback triggers only on
// sparse in-network supply after the wait threshold and respects member
// budgets" (see also spec/product/stories.md, "Story F64 — Deliver
// out-of-network single-player fallback recommendations with clean
// attribution"). A member budget facet caps priced external
// recommendations, so the stated budget must read at its full value: a
// budget written with a thousands comma ("$1,500") must read as fifteen
// hundred dollars, like the uncomma'd "$1500" form; reading only the digits
// before the comma caps the member at one dollar and filters out every
// priced rec. The plain form must not stop at four digits either, one
// decimal digit is tenths of a dollar, and a malformed comma group or a
// third decimal digit is not a budget amount at all rather than a smaller
// cap read by truncation.
test("a member budget facet with a thousands comma reads like the plain form (spec/externalFallback.md, \"Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets\")", () => {
  expect(parseMemberBudgetCents("budget $150")).toBe(15_000);
  expect(parseMemberBudgetCents("max $1500 for a venue")).toBe(150_000);
  expect(parseMemberBudgetCents("max $1,500 for a venue")).toBe(150_000);
  expect(parseMemberBudgetCents("under $10,000")).toBe(1_000_000);
  expect(parseMemberBudgetCents("under $10000")).toBe(1_000_000);
  expect(parseMemberBudgetCents("budget $50.50")).toBe(5_050);
  expect(parseMemberBudgetCents("budget $50.5")).toBe(5_050);
  expect(parseMemberBudgetCents("max $1,500.5")).toBe(150_050);
  expect(parseMemberBudgetCents("budget $12,34")).toBeUndefined();
  expect(parseMemberBudgetCents("budget $1,500.505")).toBeUndefined();
  expect(parseMemberBudgetCents("no budget stated")).toBeUndefined();
});
