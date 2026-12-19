// spec/outreachPolicy.md, "Story: Limit unsolicited messages across apps"
// spec/outreachPolicy.md, "Story: Keep minors out of introductions and recruiting"
import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import {
  initialInviteBudgetSpent,
  initialInviteInBudgetWindow,
  inviteBudgetDayMs,
  lawBudgetBelowLimitIsOpen,
  lawInvitationAtWindowEdgeLeavesTheWindow,
  lawInvitationJustSentCounts,
  lawRecruitingIsNeverATeenItemKind,
  lawRecruitingRequiresAdult,
  lawZeroBudgetIsAlwaysSpent,
  outreachRequiresAdult,
  outreachTeenItemKind,
  personDailyCap,
} from "../../core/src/generated/outreachPolicy.ts";
import { Mini } from "./mini.ts";

describe("outreachPolicy proactive limits and adult-only recruiting", () => {
  test("enforces the default daily proactive cap of 3 and rolling participation-state invitation budgets", () => {
    expect(personDailyCap).toBe(3);
    const t0 = Date.UTC(2026, 10, 10, 15, 0);
    expect(initialInviteInBudgetWindow(t0, t0, 7)).toBe(true);
    expect(initialInviteInBudgetWindow(t0, t0 + 7 * inviteBudgetDayMs - 1, 7)).toBe(true);
    expect(initialInviteInBudgetWindow(t0, t0 + 7 * inviteBudgetDayMs, 7)).toBe(false);
    expect(lawInvitationJustSentCounts(t0, 7)).toBe(true);
    expect(lawInvitationAtWindowEdgeLeavesTheWindow(t0, 7)).toBe(true);

    expect(initialInviteBudgetSpent(0, 0)).toBe(true);
    expect(initialInviteBudgetSpent(1, 2)).toBe(false);
    expect(initialInviteBudgetSpent(2, 2)).toBe(true);
    expect(lawZeroBudgetIsAlwaysSpent(0)).toBe(true);
    expect(lawBudgetBelowLimitIsOpen(1, 2)).toBe(true);
  });

  test("keeps recruiting, growth, home-help, worthwhile, and re-engagement messages adult-only", async () => {
    const adultOnlyKinds = ["growth", "invite_notice", "home_help_consent", "worthwhile", "reengage"] as const;
    for (const kind of adultOnlyKinds) {
      expect(outreachRequiresAdult(kind)).toBe(true);
      expect(outreachTeenItemKind(kind)).toBe(false);
      expect(lawRecruitingRequiresAdult(kind)).toBe(true);
      expect(lawRecruitingIsNeverATeenItemKind(kind)).toBe(true);
    }

    const w = new Mini([
      { id: "teen", name: "Tess", age: 16, area: "Williamsburg", interests: ["hiking"] },
      { id: "adult", name: "Alex", age: 29, area: "Williamsburg", interests: ["hiking"] },
    ], { app: "friendship", growth: true, plans: false, matchingEnabled: true });
    await w.onboard("teen", "adult");
    await w.say("teen", "Looking forward to local events.");
    await w.say("adult", "Looking forward to meeting people.");
    await w.run(2 * DAY);
    const teenGrowth = w.sent.filter(m => m.to === "teen" && m.meta.type === "growth_ask");
    expect(teenGrowth).toEqual([]);
  });
});
