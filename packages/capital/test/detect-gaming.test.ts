import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../../core/src/clock.ts";
import { detectGaming } from "../src/detect.ts";
import { CapitalLedger } from "../src/ledger.ts";

function seededPairLedger(outsiders: readonly string[]): { ledger: CapitalLedger; now: number } {
  const ledger = new CapitalLedger();
  let seq = 0;
  let t = 1_000;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;

  for (const member of ["m", "p", ...outsiders]) {
    ledger.record({ id: nextId("join"), t, type: "member_joined", member, age: 28 });
    t += 10;
  }

  for (let i = 0; i < 8; i++) {
    const planId = `plan-${i}`;
    const startsAt = t + HOUR;
    ledger.record({ id: nextId("acc"), t, type: "plan_accepted", member: "m", planId, kind: "plan", startsAt });
    ledger.record({ id: nextId("acc"), t, type: "plan_accepted", member: "p", planId, kind: "plan", startsAt });
    t = startsAt + HOUR;
    ledger.record({ id: nextId("att"), t, type: "plan_attended", member: "m", planId, origin: "member", publicVenue: true, counterparts: ["p"], verifiedBy: ["counterpart"] });
    ledger.record({ id: nextId("att"), t, type: "plan_attended", member: "p", planId, origin: "member", publicVenue: true, counterparts: ["m"], verifiedBy: ["counterpart"] });
    t += DAY;
  }

  return { ledger, now: t };
}

function seededTrioLedger(outsiders: readonly string[]): { ledger: CapitalLedger; now: number } {
  const ledger = new CapitalLedger();
  let seq = 0;
  let t = 1_000;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;
  const trio = ["m", "p", "q"];

  for (const member of [...trio, ...outsiders]) {
    ledger.record({ id: nextId("join"), t, type: "member_joined", member, age: 28 });
    t += 10;
  }

  for (let i = 0; i < 8; i++) {
    const planId = `trio-plan-${i}`;
    const startsAt = t + HOUR;
    for (const member of trio) {
      ledger.record({ id: nextId("acc"), t, type: "plan_accepted", member, planId, kind: "plan", startsAt });
    }
    t = startsAt + HOUR;
    for (const member of trio) {
      ledger.record({ id: nextId("att"), t, type: "plan_attended", member, planId, origin: "member", publicVenue: true, counterparts: trio.filter(x => x !== member), verifiedBy: ["counterpart"] });
    }
    t += DAY;
  }

  return { ledger, now: t };
}

describe("detectGaming reciprocal ring", () => {
  it("does not use pair attendance to make outsider-confirmed help look reciprocal", () => {
    const outsiders = ["o1", "o2", "o3", "o4", "o5"];
    const { ledger, now } = seededPairLedger(outsiders);
    let t = now;

    for (let i = 0; i < outsiders.length; i++) {
      const recipient = outsiders[i]!;
      const helpId = `help-out-${i}`;
      ledger.record({ id: `hg-${i}`, t, type: "help_given", helpId, helper: "m", recipient });
      t += HOUR;
      ledger.record({ id: `hc-${i}`, t, type: "help_confirmed", helpId, recipient, useful: true });
      t += HOUR;
    }

    expect(detectGaming(ledger.all(), t + HOUR).map(f => f.kind)).toEqual(["staged_meetup"]);
  });

  it("still flags a pair whose non-attendance credits are reciprocal", () => {
    const { ledger, now } = seededPairLedger([]);
    let t = now;

    for (let i = 0; i < 5; i++) {
      const helpId = `help-pair-${i}`;
      ledger.record({ id: `hg-${i}`, t, type: "help_given", helpId, helper: "m", recipient: "p" });
      t += HOUR;
      ledger.record({ id: `hc-${i}`, t, type: "help_confirmed", helpId, recipient: "p", useful: true });
      t += HOUR;
    }

    expect(detectGaming(ledger.all(), t + HOUR).map(f => f.kind)).toEqual([
      "reciprocal_ring",
      "staged_meetup",
    ]);
  });

  it("does not use trio attendance to make outsider-confirmed help look reciprocal", () => {
    const outsiders = ["o1", "o2", "o3", "o4", "o5"];
    const { ledger, now } = seededTrioLedger(outsiders);
    let t = now;

    for (let i = 0; i < outsiders.length; i++) {
      const recipient = outsiders[i]!;
      const helpId = `help-trio-out-${i}`;
      ledger.record({ id: `hg-${i}`, t, type: "help_given", helpId, helper: "m", recipient });
      t += HOUR;
      ledger.record({ id: `hc-${i}`, t, type: "help_confirmed", helpId, recipient, useful: true });
      t += HOUR;
    }

    expect(detectGaming(ledger.all(), t + HOUR).map(f => f.kind)).toEqual(["staged_meetup"]);
  });

  it("still flags a trio whose non-attendance credits are reciprocal", () => {
    const { ledger, now } = seededTrioLedger([]);
    let t = now;

    for (let i = 0; i < 5; i++) {
      const helpId = `help-trio-pair-${i}`;
      ledger.record({ id: `hg-${i}`, t, type: "help_given", helpId, helper: "m", recipient: "p" });
      t += HOUR;
      ledger.record({ id: `hc-${i}`, t, type: "help_confirmed", helpId, recipient: "p", useful: true });
      t += HOUR;
    }

    const flags = detectGaming(ledger.all(), t + HOUR);
    expect(flags.map(f => f.kind)).toEqual([
      "reciprocal_ring",
      "staged_meetup",
    ]);
    expect(flags.find(f => f.kind === "reciprocal_ring")).toMatchObject({
      members: ["m", "p"],
      evidence: { ringSize: 2 },
    });
    expect(flags.find(f => f.kind === "staged_meetup")).toMatchObject({
      members: ["m", "p", "q"],
    });
  });
});

describe("detectGaming staged pair keys", () => {
  it("does not merge two pairs whose ids join to the same pipe-separated key", () => {
    const ledger = new CapitalLedger();
    let seq = 0;
    let t = 1_000;
    const nextId = (prefix: string) => `${prefix}-${++seq}`;
    // "a|b" + "c" and "a" + "b|c" both join to "a|b|c" under a "|" key.
    const pairs: [string, string][] = [["a|b", "c"], ["a", "b|c"]];
    for (const member of ["a|b", "c", "a", "b|c"]) {
      ledger.record({ id: nextId("join"), t, type: "member_joined", member, age: 28 });
      t += 10;
    }
    for (const [prefix, pair] of [["pa", pairs[0]!], ["pb", pairs[1]!]] as const) {
      for (let i = 0; i < 4; i++) {
        const planId = `${prefix}-${i}`;
        const startsAt = t + HOUR;
        for (const member of pair) {
          ledger.record({ id: nextId("acc"), t, type: "plan_accepted", member, planId, kind: "plan", startsAt });
        }
        t = startsAt + HOUR;
        for (const member of pair) {
          ledger.record({ id: nextId("att"), t, type: "plan_attended", member, planId, origin: "member", publicVenue: true, counterparts: pair.filter(x => x !== member), verifiedBy: ["counterpart"] });
        }
        t += DAY;
      }
    }
    // Each pair attended 4 plans, below stagedRepeat (6): no staged_meetup flag.
    // On a "|" joined key the two pairs merge to 8 plans and flag the wrong pair.
    expect(detectGaming(ledger.all(), t + HOUR)).toEqual([]);
  });
});
