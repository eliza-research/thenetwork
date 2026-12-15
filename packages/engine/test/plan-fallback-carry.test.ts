import { describe, expect, test } from "vitest";
import type { NetworkEvent } from "@thenetwork/core";
import { DEFAULT_PLANS } from "../src/config.ts";
import { planFallback, type Plan, type PlanRun } from "../src/plans.ts";

const NOW = Date.UTC(2026, 11, 16, 15, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

const plan: Plan = {
  id: "plan_test",
  city: "nyc",
  activityId: "group_run",
  place: { name: "Central Park" },
  window: { start: NOW + 3 * DAY, end: NOW + 3 * DAY + 60 * 60 * 1000 },
  invited: ["a", "b", "c", "d"],
  alternates: [],
  partner: false,
  size: { min: 3, target: 4, max: 6 },
  quorum: 3,
  probeDeadline: NOW + DAY,
  score: 0,
  u: {},
  familiar: {},
  createdAt: NOW,
  category: "social",
};

const runWithYes = (yes: string[]): PlanRun => ({
  plan,
  answers: Object.fromEntries(plan.invited.map(id => [id, yes.includes(id) ? "yes" as const : "no" as const])),
  bench: [],
  stage: "closed",
});

describe("planFallback carry", () => {
  test("two yes-sayers rescued by a smaller partner plan still carry their demand", () => {
    const { fallback, carry } = planFallback(runWithYes(["a", "b"]), NOW, []);
    expect(fallback.kind).toBe("smaller");
    expect(carry).toEqual([
      { memberId: "a", activityId: "group_run", until: NOW + 10 * DAY },
      { memberId: "b", activityId: "group_run", until: NOW + 10 * DAY },
    ]);
  });

  test("three yes-sayers rescued by a smaller group still carry their demand", () => {
    const { fallback, carry } = planFallback(runWithYes(["a", "b", "c"]), NOW, []);
    expect(fallback.kind).toBe("smaller");
    expect(carry.map(c => c.memberId)).toEqual(["a", "b", "c"]);
    expect(carry.every(c => c.activityId === "group_run" && c.until === NOW + 10 * DAY)).toBe(true);
  });

  const breweryRun: NetworkEvent = {
    id: "ev21", title: "21+ brewery run club", city: "nyc",
    start: NOW + 2 * DAY, end: NOW + 2 * DAY + 60 * 60 * 1000,
    tags: ["running"], category: "social",
    listing: { url: "https://example.com/ev21", venue: "Brewery", lat: 40.7, lng: -74 },
  };

  test("a solo event the yes-sayers may not attend is not offered", () => {
    const { fallback } = planFallback(runWithYes(["a"]), NOW, [breweryRun], DEFAULT_PLANS,
      (event, members) => event.id !== "ev21" && members.length > 0);
    expect(fallback.kind).toBe("next_week");
  });

  test("a solo event with no attendance check is not offered", () => {
    const { fallback } = planFallback(runWithYes(["a"]), NOW, [breweryRun]);
    expect(fallback.kind).toBe("next_week");
  });

  test("a solo event every yes-sayer may attend is still offered", () => {
    const seen: string[][] = [];
    const { fallback } = planFallback(runWithYes(["a"]), NOW, [breweryRun], DEFAULT_PLANS,
      (_event, members) => { seen.push([...members]); return true; });
    expect(fallback).toEqual({ kind: "solo_event", members: ["a"], eventId: "ev21" });
    expect(seen).toEqual([["a"]]);
  });
});
