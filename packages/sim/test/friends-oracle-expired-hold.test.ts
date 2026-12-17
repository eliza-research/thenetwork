import { describe, expect, test } from "vitest";
import { oracleMatcher, slotsFor } from "../src/apps/friends/baselines";
import { FRIEND_ACTIVITIES } from "../src/apps/friends/persona";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const IDS = ["a", "b", "c"];

function repeatInvited(safetyHolds: { memberId: string; from: number; to?: number }[]): string[] {
  const activity = FRIEND_ACTIVITIES.find(a => slotsFor(a.id).length > 0)!;
  const personas = IDS.map(id => ({ id, hidden: { isMinor: false, home: "test-hood" } }));
  const byId = new Map(personas.map(p => [p.id, p]));
  const world = {
    personas,
    oracle: {
      p: (id: string) => byId.get(id),
      free: () => true,
      appetite: () => 0,
      P: { positive: 0.5 },
    },
    state: { outcomes: [{ at: NOW, attended: IDS, activityId: activity.id }] },
    lastEnjoy: new Map(IDS.map(id => [id, 0.9])),
  };
  const ctx = { week: 0, snapshot: { now: NOW, safetyHolds }, rng: {} };
  const proposals = oracleMatcher(world as never).propose(ctx as never);
  return (proposals as unknown as { invited: string[] }[])[0]?.invited ?? [];
}

describe("oracle matcher safety holds", () => {
  test("an expired or not-yet-started hold does not exclude a member, like the engine and visible profiles", () => {
    expect(repeatInvited([{ memberId: "c", from: NOW - 2 * DAY, to: NOW - DAY }])).toEqual(IDS);
    expect(repeatInvited([{ memberId: "c", from: NOW + DAY }])).toEqual(IDS);
  });

  test("a current hold still excludes the member", () => {
    expect(repeatInvited([{ memberId: "c", from: NOW - DAY, to: NOW + DAY }])).toEqual(["a", "b"]);
    expect(repeatInvited([{ memberId: "c", from: NOW - DAY }])).toEqual(["a", "b"]);
  });
});
