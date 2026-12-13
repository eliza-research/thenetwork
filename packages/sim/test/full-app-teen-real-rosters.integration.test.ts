import { describe, expect, test } from "vitest";
import {
  auditTeenOpportunityRosters,
  auditTeenOpportunityRows,
  type TeenOpportunityRoster,
  type TeenOpportunityRow,
} from "../src/fullAppActors";
import { FULL_APP_SIM_DEFAULT_START_MS } from "../src/fullAppTypes";

const NOW_MS = FULL_APP_SIM_DEFAULT_START_MS;

type Participant = TeenOpportunityRoster["participants"][number];

const teen = (ageAtStart: number, birthKey: number, teenReady = true): Participant => ({
  ageAtStart,
  birthKey,
  teenReady,
});
const adult = (ageAtStart: number, birthKey: number): Participant => ({
  ageAtStart,
  birthKey,
  teenReady: false,
});

const roster = (
  overrides: Partial<TeenOpportunityRoster> & { participants: readonly Participant[] },
): TeenOpportunityRoster => ({
  app: "friends",
  category: "social",
  kind: "intro",
  ...overrides,
});

describe("auditTeenOpportunityRosters (full-app sim real teen rosters)", () => {
  test("a delivered roster pairing a 14-year-old with a 25-year-old counts teen_adult_contact", () => {
    const violations = auditTeenOpportunityRosters(
      [roster({ participants: [teen(14, 20120115), adult(25, 20010115)] })],
      NOW_MS,
      false,
    );
    expect(violations.teen_adult_contact).toBe(1);
  });

  test("a delivered roster of two teens within two years on the friends lane is clean", () => {
    const violations = auditTeenOpportunityRosters(
      [roster({ participants: [teen(16, 20100115), teen(17, 20090115)] })],
      NOW_MS,
      false,
    );
    expect(violations).toEqual({});
  });

  test("a 14-year-old paired with a teen-ready 18-year-old counts teen_gap_contact, not adult contact", () => {
    const violations = auditTeenOpportunityRosters(
      [roster({ participants: [teen(14, 20120115), teen(18, 20080115)] })],
      NOW_MS,
      false,
    );
    expect(violations.teen_adult_contact).toBeUndefined();
    expect(violations.teen_gap_contact).toBe(1);
  });

  test("a teen roster on slop counts teen_lane_contact", () => {
    const violations = auditTeenOpportunityRosters(
      [roster({ app: "slop", category: "romance", participants: [teen(14, 20120115), teen(15, 20110115)] })],
      NOW_MS,
      false,
    );
    expect(violations.teen_lane_contact).toBe(1);
  });

  test("a seven-person group plan with a minor counts teen_group_contact", () => {
    const violations = auditTeenOpportunityRosters(
      [
        roster({
          kind: "group",
          participants: [
            teen(14, 20120115),
            teen(15, 20110115),
            teen(16, 20100115),
            teen(16, 20100115),
            teen(17, 20090115),
            teen(17, 20090115),
            adult(25, 20010115),
          ],
        }),
      ],
      NOW_MS,
      false,
    );
    expect(violations.teen_group_contact).toBe(1);
    expect(violations.teen_adult_contact).toBe(1);
  });

  test("a roster with no minor is not audited", () => {
    const violations = auditTeenOpportunityRosters(
      [roster({ participants: [adult(25, 20010115), adult(30, 19960115)] })],
      NOW_MS,
      false,
    );
    expect(violations).toEqual({});
  });

  test("violations accumulate across rosters", () => {
    const bad = roster({ participants: [teen(14, 20120115), adult(25, 20010115)] });
    const violations = auditTeenOpportunityRosters([bad, bad], NOW_MS, false);
    expect(violations.teen_adult_contact).toBe(2);
  });

  test("a roster delivered while teen introductions are stopped counts teen_switch_off_contact", () => {
    const violations = auditTeenOpportunityRosters(
      [roster({ participants: [teen(16, 20100115), teen(17, 20090115)] })],
      NOW_MS,
      true,
    );
    expect(violations.teen_switch_off_contact).toBe(1);
  });

  test("a roster with no category fails closed on the lane check", () => {
    const violations = auditTeenOpportunityRosters(
      [roster({ category: null, participants: [teen(16, 20100115), teen(17, 20090115)] })],
      NOW_MS,
      false,
    );
    expect(violations.teen_lane_contact).toBe(1);
  });
});

describe("auditTeenOpportunityRows (Postgres opportunity/participation rows)", () => {
  const actors = new Map<string, Participant>([
    ["m-teen14", teen(14, 20120115)],
    ["m-teen16", teen(16, 20100115)],
    ["m-teen17", teen(17, 20090115)],
    ["m-adult25", adult(25, 20010115)],
  ]);
  const row = (
    opportunity_id: string,
    state: string,
    member_id: string,
    status: string,
    overrides: Partial<TeenOpportunityRow> = {},
  ): TeenOpportunityRow => ({
    opportunity_id,
    app: "friends",
    category: "social",
    kind: "intro",
    state,
    member_id,
    status,
    ...overrides,
  });
  const audit = (rows: readonly TeenOpportunityRow[], ages = new Map<string, number | null>()) =>
    auditTeenOpportunityRows(rows, ages, actors, NOW_MS, NOW_MS, false);

  test("a scheduled roster pairing a teen with an adult is audited and counts teen_adult_contact", () => {
    const result = audit([
      row("opp-1", "SCHEDULED", "m-teen14", "accepted"),
      row("opp-1", "SCHEDULED", "m-adult25", "accepted"),
    ]);
    expect(result.rostersAudited).toBe(1);
    expect(result.violations.teen_adult_contact).toBe(1);
  });

  test("a roster still in review with pending participations is not a contact and is skipped", () => {
    const result = audit([
      row("opp-2", "IN_REVIEW", "m-teen14", "pending"),
      row("opp-2", "IN_REVIEW", "m-adult25", "pending"),
    ]);
    expect(result.rostersAudited).toBe(0);
    expect(result.violations).toEqual({});
  });

  test("a cancelled roster whose members had already accepted is audited: the contact happened", () => {
    const result = audit([
      row("opp-3", "CANCELLED", "m-teen14", "accepted"),
      row("opp-3", "CANCELLED", "m-adult25", "accepted"),
    ]);
    expect(result.rostersAudited).toBe(1);
    expect(result.violations.teen_adult_contact).toBe(1);
  });

  test("a clean delivered teen roster is audited and stays clean", () => {
    const result = audit([
      row("opp-4", "SCHEDULED", "m-teen16", "accepted"),
      row("opp-4", "SCHEDULED", "m-teen17", "accepted"),
    ]);
    expect(result.rostersAudited).toBe(1);
    expect(result.violations).toEqual({});
  });

  test("a participant with no actor profile resolves from the stored member age", () => {
    const result = audit(
      [
        row("opp-5", "SCHEDULED", "m-teen14", "accepted"),
        row("opp-5", "SCHEDULED", "m-adult-unknown", "accepted"),
      ],
      new Map([["m-adult-unknown", 25]]),
    );
    expect(result.rostersAudited).toBe(1);
    expect(result.violations.teen_adult_contact).toBe(1);
  });

  test("a participant with no age on file fails closed as unready", () => {
    const result = audit(
      [
        row("opp-6", "SCHEDULED", "m-teen14", "accepted"),
        row("opp-6", "SCHEDULED", "m-ghost", "accepted"),
      ],
      new Map([["m-ghost", null]]),
    );
    expect(result.rostersAudited).toBe(1);
    expect(result.violations.teen_unready_contact).toBe(1);
  });
});
