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

  it("includes the intermediary of a two-hop reciprocal ring in the flag members", () => {
    const ledger = new CapitalLedger();
    let t = 1_000;
    for (const member of ["A", "B", "C"]) {
      ledger.record({ id: `join-${member}`, t, type: "member_joined", member, age: 28 });
      t += 10;
    }
    // C confirms five of A's help credits.
    for (let i = 0; i < 5; i++) {
      ledger.record({ id: `hg-ac-${i}`, t, type: "help_given", helpId: `help-ac-${i}`, helper: "A", recipient: "C" });
      t += HOUR;
      ledger.record({ id: `hc-ac-${i}`, t, type: "help_confirmed", helpId: `help-ac-${i}`, recipient: "C", useful: true });
      t += HOUR;
    }
    // A confirms B once and B confirms C once: A->B->C->A.
    ledger.record({ id: "hg-ba", t, type: "help_given", helpId: "help-ba", helper: "B", recipient: "A" });
    t += HOUR;
    ledger.record({ id: "hc-ba", t, type: "help_confirmed", helpId: "help-ba", recipient: "A", useful: true });
    t += HOUR;
    ledger.record({ id: "hg-cb", t, type: "help_given", helpId: "help-cb", helper: "C", recipient: "B" });
    t += HOUR;
    ledger.record({ id: "hc-cb", t, type: "help_confirmed", helpId: "help-cb", recipient: "B", useful: true });

    const flags = detectGaming(ledger.all(), t + HOUR);
    expect(flags.find(f => f.kind === "reciprocal_ring")).toMatchObject({
      members: ["A", "B", "C"],
      evidence: { ringSize: 3 },
    });
  });

  it("does not flag a ring whose intermediary expansion exceeds the size cap", () => {
    const ledger = new CapitalLedger();
    let t = 1_000;
    const intermediaries = ["B1", "B2", "B3", "B4", "B5", "B6"];
    for (const member of ["A", "C", ...intermediaries]) {
      ledger.record({ id: `join-${member}`, t, type: "member_joined", member, age: 28 });
      t += 10;
    }
    for (let i = 0; i < 5; i++) {
      ledger.record({ id: `hg-ac-${i}`, t, type: "help_given", helpId: `help-ac-${i}`, helper: "A", recipient: "C" });
      t += HOUR;
      ledger.record({ id: `hc-ac-${i}`, t, type: "help_confirmed", helpId: `help-ac-${i}`, recipient: "C", useful: true });
      t += HOUR;
    }
    for (const b of intermediaries) {
      ledger.record({ id: `hg-${b}a`, t, type: "help_given", helpId: `help-${b}a`, helper: b, recipient: "A" });
      t += HOUR;
      ledger.record({ id: `hc-${b}a`, t, type: "help_confirmed", helpId: `help-${b}a`, recipient: "A", useful: true });
      t += HOUR;
      ledger.record({ id: `hg-c${b}`, t, type: "help_given", helpId: `help-c${b}`, helper: "C", recipient: b });
      t += HOUR;
      ledger.record({ id: `hc-c${b}`, t, type: "help_confirmed", helpId: `help-c${b}`, recipient: b, useful: true });
      t += HOUR;
    }

    const flags = detectGaming(ledger.all(), t + HOUR);
    expect(flags.find(f => f.kind === "reciprocal_ring")).toBeUndefined();
  });
});

describe("detectGaming separator-bearing member ids", () => {
  it("does not merge staged pairs whose member ids contain the separator", () => {
    const ledger = new CapitalLedger();
    let seq = 0;
    let t = 1_000;
    const nextId = (prefix: string) => `${prefix}-${++seq}`;
    for (const member of ["a|b", "c", "a", "b|c"]) {
      ledger.record({ id: nextId("join"), t, type: "member_joined", member, age: 28 });
      t += 10;
    }
    const seedPair = (first: string, second: string, prefix: string) => {
      for (let i = 0; i < 3; i++) {
        const planId = `${prefix}-${i}`;
        const startsAt = t + HOUR;
        ledger.record({ id: nextId("acc"), t, type: "plan_accepted", member: first, planId, kind: "plan", startsAt });
        ledger.record({ id: nextId("acc"), t, type: "plan_accepted", member: second, planId, kind: "plan", startsAt });
        t = startsAt + HOUR;
        ledger.record({ id: nextId("att"), t, type: "plan_attended", member: first, planId, origin: "member", publicVenue: true, counterparts: [second], verifiedBy: ["counterpart"] });
        ledger.record({ id: nextId("att"), t, type: "plan_attended", member: second, planId, origin: "member", publicVenue: true, counterparts: [first], verifiedBy: ["counterpart"] });
        t += DAY;
      }
    };
    // Under the old separator-joined staged-pair key, "a|b" + "c" and
    // "a" + "b|c" both encoded as "a|b|c", merging 3 + 3 plans into one
    // pair at the stagedRepeat threshold of 6.
    seedPair("a|b", "c", "plan-x");
    seedPair("a", "b|c", "plan-y");
    expect(detectGaming(ledger.all(), t)).toEqual([]);
  });
});
