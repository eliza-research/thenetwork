import { expect, test } from "vitest";
import { parseMemberBudgetCents } from "../service/fallback.ts";

// A member budget facet caps priced external recommendations. A budget
// written with a thousands comma ("$1,500") must read as fifteen hundred
// dollars, like the uncomma'd "$1500" form; reading only the digits before
// the comma caps the member at one dollar and filters out every priced rec.
test("a member budget facet with a thousands comma reads like the plain form", () => {
  expect(parseMemberBudgetCents("budget $150")).toBe(15_000);
  expect(parseMemberBudgetCents("max $1500 for a venue")).toBe(150_000);
  expect(parseMemberBudgetCents("max $1,500 for a venue")).toBe(150_000);
  expect(parseMemberBudgetCents("under $10,000")).toBe(1_000_000);
  expect(parseMemberBudgetCents("budget $50.50")).toBe(5_050);
  expect(parseMemberBudgetCents("no budget stated")).toBeUndefined();
});
