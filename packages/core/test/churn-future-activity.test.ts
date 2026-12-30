import { describe, expect, test } from "vitest";
import { DAY } from "../src/clock.ts";
import { classifyChurnReason } from "../src/analytics/engine.ts";
import type { MemberLifecycleRecord } from "../src/analytics/types.ts";

const joinedAt = Date.UTC(2026, 9, 1);
const now = joinedAt + 10 * DAY;
const member = (activeDays: number[]): MemberLifecycleRecord => ({
  memberKey: "member",
  appId: "slop",
  city: "nyc",
  joinedAt,
  ageBand: "18+",
  onboardingComplete: true,
  firstProposalAt: joinedAt + DAY,
  activeDays,
});

describe("churn classification", () => {
  test("activity dated after the member's age does not retain them", () => {
    expect(classifyChurnReason(member([30]), now)).toBe("churn_cold_start_no_match");
    expect(classifyChurnReason(member([11]), now)).toBe("churn_cold_start_no_match");
    expect(classifyChurnReason(member([Number.NaN]), now)).toBe("churn_cold_start_no_match");
    expect(classifyChurnReason(member([Number.POSITIVE_INFINITY]), now)).toBe("churn_cold_start_no_match");
  });

  test("activity inside the member's age still retains them", () => {
    expect(classifyChurnReason(member([7]), now)).toBe("retained_core_value");
    expect(classifyChurnReason(member([10]), now)).toBe("retained_core_value");
    expect(classifyChurnReason(member([7, 30]), now)).toBe("retained_core_value");
  });
});
