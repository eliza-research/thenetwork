// spec/participationBudgets.md, "Story: Set how often Eliza can offer opportunities"
// spec/participationBudgets.md, "Story: Receive separately budgeted plans and check-ins"
import { describe, expect, test } from "vitest";
import {
  availabilityCheckInBudget,
  initialInviteBudget,
  lawMinorKeepsQuietBudget,
  lawMinorNeverAboveOneInvite,
  lawNoGeneralUnsolicitedBudgetForReceivingOrPaused,
  lawPausedMinorGetsNoInvites,
  minorInitialInviteBudget,
  minorInviteBudget,
  planInviteBudget,
  stricterInviteBudget,
  unsolicitedStateBudget,
} from "../../core/src/generated/participationBudgets.ts";
import { capFor, defaultCadence, type MemberAttention } from "../src/attention.ts";
import {
  DEFAULT_ATTENTION,
  DEFAULT_CONFIG,
  DEFAULT_PLANS,
  resolveAttention,
  resolveConfig,
  resolvePlans,
} from "../src/config.ts";

const memberAttention = (
  state: MemberAttention["state"],
  age: number,
  overrides: Partial<MemberAttention> = {},
): MemberAttention => ({
  memberId: "m1",
  state,
  age,
  tz: "America/New_York",
  quietHours: [22, 8],
  onlyWhenAsked: false,
  prefs: defaultCadence(state),
  ...overrides,
});

describe("participationBudgets state caps and minor caps", () => {
  test("each participation state sets the default initial invite cap and excludes receiving/paused from general unsolicited outreach", () => {
    expect(initialInviteBudget("open")).toEqual({ limit: 4, periodDays: 7 });
    expect(initialInviteBudget("normal")).toEqual({ limit: 2, periodDays: 7 });
    expect(initialInviteBudget("quiet")).toEqual({ limit: 1, periodDays: 30 });
    expect(initialInviteBudget("receiving")).toEqual({ limit: 2, periodDays: 7 });
    expect(initialInviteBudget("paused")).toEqual({ limit: 0, periodDays: 7 });
    expect(initialInviteBudget("unknown_state")).toEqual({ limit: 2, periodDays: 7 });

    // General unsolicited lane zeroes receiving and paused
    expect(unsolicitedStateBudget("receiving")).toEqual({ limit: 0, periodDays: 7 });
    expect(unsolicitedStateBudget("paused")).toEqual({ limit: 0, periodDays: 7 });
    expect(unsolicitedStateBudget("open")).toEqual({ limit: 4, periodDays: 7 });
    expect(unsolicitedStateBudget("normal")).toEqual({ limit: 2, periodDays: 7 });
    expect(unsolicitedStateBudget("quiet")).toEqual({ limit: 1, periodDays: 30 });

    for (const s of ["open", "normal", "quiet", "receiving", "paused", "other"]) {
      expect(lawNoGeneralUnsolicitedBudgetForReceivingOrPaused(s)).toBe(true);
    }

    // Engine config matches participationBudgets state caps
    const cfg = resolveConfig({});
    expect(cfg.budgets.open).toEqual({ limit: 4, periodDays: 7 });
    expect(cfg.budgets.normal).toEqual({ limit: 2, periodDays: 7 });
    expect(cfg.budgets.quiet).toEqual({ limit: 1, periodDays: 30 });
    expect(cfg.budgets.receiving).toEqual({ limit: 2, periodDays: 7 });
    expect(cfg.budgets.paused).toEqual({ limit: 0, periodDays: 7 });
  });

  test("minor solo offers use the stricter of 1/7d and the member's state cap through attention.capFor", () => {
    expect(minorInitialInviteBudget).toEqual({ limit: 1, periodDays: 7 });
    expect(stricterInviteBudget({ limit: 1, periodDays: 7 }, { limit: 1, periodDays: 30 })).toEqual({ limit: 1, periodDays: 30 });
    expect(stricterInviteBudget({ limit: 1, periodDays: 7 }, { limit: 4, periodDays: 7 })).toEqual({ limit: 1, periodDays: 7 });

    expect(minorInviteBudget("open")).toEqual({ limit: 1, periodDays: 7 });
    expect(minorInviteBudget("normal")).toEqual({ limit: 1, periodDays: 7 });
    expect(minorInviteBudget("receiving")).toEqual({ limit: 1, periodDays: 7 });
    expect(minorInviteBudget("quiet")).toEqual({ limit: 1, periodDays: 30 });
    expect(minorInviteBudget("paused")).toEqual({ limit: 0, periodDays: 7 });

    for (const s of ["open", "normal", "quiet", "receiving", "paused"]) {
      expect(lawMinorKeepsQuietBudget(s)).toBe(true);
      expect(lawPausedMinorGetsNoInvites(s)).toBe(true);
      expect(lawMinorNeverAboveOneInvite(s)).toBe(true);
    }

    // Production attention.ts capFor
    expect(capFor(memberAttention("open", 28))).toEqual({ limit: 4, periodDays: 7 });
    expect(capFor(memberAttention("open", 16))).toEqual({ limit: 1, periodDays: 7 });
    expect(capFor(memberAttention("normal", 15))).toEqual({ limit: 1, periodDays: 7 });
    expect(capFor(memberAttention("quiet", 16))).toEqual({ limit: 1, periodDays: 30 });
    expect(capFor(memberAttention("paused", 16)).limit).toBe(0);
    // Explicit capOverride can lower but never exceed state/minor cap
    expect(capFor(memberAttention("open", 16, { prefs: { ...defaultCadence("open"), capOverride: 5 } }))).toEqual({ limit: 1, periodDays: 7 });
    expect(capFor(memberAttention("open", 28, { prefs: { ...defaultCadence("open"), capOverride: 1 } }))).toEqual({ limit: 1, periodDays: 7 });
  });
});

describe("participationBudgets separate plan and check-in lanes", () => {
  test("plan and weekly check-in lanes each allow one item per seven days independently of general state caps", () => {
    expect(planInviteBudget).toEqual({ limit: 1, periodDays: 7 });
    expect(availabilityCheckInBudget).toEqual({ limit: 1, periodDays: 7 });
    expect(DEFAULT_PLANS.allowance).toMatchObject({ enabled: true, limit: 1, periodDays: 7 });
  });
});

test("resolved configs do not share nested defaults with DEFAULT_*", () => {
  const cfg = resolveConfig();
  cfg.exploration.rate = 0.99;
  cfg.cities.push("la" as never);
  expect(DEFAULT_CONFIG.exploration.rate).not.toBe(0.99);
  expect(DEFAULT_CONFIG.cities).not.toContain("la");
  expect(resolveConfig().exploration.rate).toBe(DEFAULT_CONFIG.exploration.rate);
  const att = resolveAttention();
  att.digest.hour = 3;
  expect(DEFAULT_ATTENTION.digest.hour).toBe(12);
  const plans = resolvePlans();
  plans.size.min = 6;
  expect(DEFAULT_PLANS.size.min).toBe(3);
});
