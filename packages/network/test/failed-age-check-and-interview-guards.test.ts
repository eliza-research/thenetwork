import { describe, expect, test } from "vitest";
import { DAY, HOUR, type Facet, type MemberId } from "@thenetwork/core";
import type { ConsentNetwork } from "../src/network.ts";
import { Mini } from "./mini.ts";

type NetworkInternals = {
  rosterSideOf(id: MemberId): { adult: boolean; ready: boolean; birthKey: number };
  adultMember(id: MemberId): boolean;
  relayHost(): {
    member(id: MemberId): {
      id: MemberId;
      firstName: string;
      age: number | undefined;
      optedOut: boolean;
      held: boolean;
      markedMinor: boolean;
    } | undefined;
  };
  syncRecord(m: ReturnType<ConsentNetwork["member"]>): boolean;
};

function internals(net: ConsentNetwork): NetworkInternals {
  return net as unknown as NetworkInternals;
}

function makeFailedAgeFacet(memberId: MemberId, now: number): Facet {
  return {
    id: `${memberId}:verify:age:fail`,
    memberId,
    kind: "fact",
    value: "Age verification failed",
    tags: ["verify:age:fail"],
    scope: "agent_private",
    provenance: "vouched",
    confidence: 1,
    validFrom: now - HOUR,
    validTo: now + 365 * DAY,
    confirmedByMember: true,
  };
}

function makeMini(specs: { id: MemberId; name: string; age?: number }[]) {
  return new Mini(
    specs.map(s => ({ ...s, area: "Williamsburg", interests: ["coffee"] })),
    { app: "friendship", city: "nyc", plans: false, growth: false, arrivalBriefs: false },
  );
}

describe("hasFailedAgeCheck enforcement in ConsentNetwork", () => {
  test("blocks adult status and marks age in doubt when adult member has ageCheckFailed: true", () => {
    const sim = makeMini([
      { id: "adult-ok", name: "Alex Clean", age: 25 },
      { id: "adult-fail", name: "Blair Fail", age: 25 },
      { id: "adult-fail-cold", name: "Casey Cold", age: 25 },
    ]);
    sim.verify("adult-ok");
    Object.assign(sim.members.find(m => m.id === "adult-ok")!, { ageCheckPassed: true });
    Object.assign(sim.members.find(m => m.id === "adult-fail")!, { ageCheckFailed: true });
    Object.assign(sim.members.find(m => m.id === "adult-fail-cold")!, { ageCheckFailed: true });

    sim.net.member("adult-ok");
    sim.net.member("adult-fail");

    const net = internals(sim.net);
    expect(net.rosterSideOf("adult-ok").adult).toBe(true);
    expect(net.adultMember("adult-ok")).toBe(true);
    expect(net.relayHost().member("adult-ok")?.age).toBe(25);
    expect(sim.net.ageInDoubt("adult-ok")).toBe(false);

    expect(net.rosterSideOf("adult-fail").adult).toBe(false);
    expect(net.adultMember("adult-fail")).toBe(false);
    expect(net.relayHost().member("adult-fail")?.age).toBeUndefined();
    expect(sim.net.ageInDoubt("adult-fail")).toBe(true);

    // Also fail closed when ageInDoubt hydrates a member not yet loaded into this.members.
    expect(sim.net.ageInDoubt("adult-fail-cold")).toBe(true);
    expect(net.rosterSideOf("adult-fail-cold").adult).toBe(false);
    expect(net.adultMember("adult-fail-cold")).toBe(false);
    expect(net.relayHost().member("adult-fail-cold")?.age).toBeUndefined();
  });

  test("blocks adult status and marks age in doubt when adult member has a confirmed verify:age:fail facet", () => {
    const sim = makeMini([
      { id: "facet-fail", name: "Dana Facet", age: 25 },
    ]);
    // Even if a prior pass flag/facet exists, an active verify:age:fail facet must fail closed.
    sim.verify("facet-fail");
    Object.assign(sim.members.find(m => m.id === "facet-fail")!, { ageCheckPassed: true });
    sim.facets.push(makeFailedAgeFacet("facet-fail", sim.clock.now()));

    sim.net.member("facet-fail");

    const net = internals(sim.net);
    expect(net.rosterSideOf("facet-fail").adult).toBe(false);
    expect(net.adultMember("facet-fail")).toBe(false);
    expect(net.relayHost().member("facet-fail")?.age).toBeUndefined();
    expect(sim.net.ageInDoubt("facet-fail")).toBe(true);
  });

  test("does not clear minor via minor_aged_up or maturedSignup when ageCheckFailed: true", () => {
    const sim = makeMini([
      { id: "minor-flag", name: "Evan Flag", age: 17 },
      { id: "minor-matured", name: "Fran Matured", age: 17 },
    ]);
    const flagMember = sim.net.member("minor-flag");
    const maturedMember = sim.net.member("minor-matured");
    expect(flagMember.minor).toBe(true);
    expect(maturedMember.minor).toBe(true);

    Object.assign(sim.members.find(m => m.id === "minor-flag")!, { age: 18, ageCheckFailed: true });
    Object.assign(sim.members.find(m => m.id === "minor-matured")!, {
      age: 18,
      ageCheckFailed: true,
      maturedSignup: true,
    });
    sim.clock.advance(DAY);

    const net = internals(sim.net);
    expect(net.syncRecord(flagMember)).toBe(true);
    expect(flagMember.minor).toBe(true);
    expect(net.rosterSideOf("minor-flag").adult).toBe(false);
    expect(sim.net.ageInDoubt("minor-flag")).toBe(true);

    expect(net.syncRecord(maturedMember)).toBe(true);
    expect(maturedMember.minor).toBe(true);
    expect(net.rosterSideOf("minor-matured").adult).toBe(false);
    expect(sim.net.ageInDoubt("minor-matured")).toBe(true);

    expect(sim.log("minor_aged_up")).toHaveLength(0);
  });

  test("does not clear minor via minor_aged_up when verify:age:fail facet is present, while clean minor ages up", () => {
    const sim = makeMini([
      { id: "minor-facet", name: "Gabe Facet", age: 17 },
      { id: "minor-clean", name: "Hana Clean", age: 17 },
    ]);
    const facetMember = sim.net.member("minor-facet");
    const cleanMember = sim.net.member("minor-clean");
    expect(facetMember.minor).toBe(true);
    expect(cleanMember.minor).toBe(true);

    Object.assign(sim.members.find(m => m.id === "minor-facet")!, { age: 18 });
    sim.facets.push(makeFailedAgeFacet("minor-facet", sim.clock.now() + DAY));
    Object.assign(sim.members.find(m => m.id === "minor-clean")!, { age: 18 });
    sim.clock.advance(DAY);

    const net = internals(sim.net);
    expect(net.syncRecord(facetMember)).toBe(true);
    expect(facetMember.minor).toBe(true);
    expect(net.rosterSideOf("minor-facet").adult).toBe(false);
    expect(sim.net.ageInDoubt("minor-facet")).toBe(true);

    expect(net.syncRecord(cleanMember)).toBe(false);
    expect(cleanMember.minor).toBe(false);
    expect(net.rosterSideOf("minor-clean").adult).toBe(true);
    expect(sim.net.ageInDoubt("minor-clean")).toBe(false);
    expect(sim.log("minor_aged_up").map(l => l.detail.memberId)).toEqual(["minor-clean"]);
  });
});

describe("markInterviewAsked existence and safety/account guards", () => {
  test("refuses unknown and removed members without creating phantom entries in memberList()", () => {
    const sim = makeMini([
      { id: "removed-member", name: "Remy Gone", age: 25 },
    ]);
    Object.assign(sim.members.find(m => m.id === "removed-member")!, { accountStatus: "removed" });

    sim.net.markInterviewAsked("unknown-ghost");
    sim.net.markInterviewAsked("removed-member");

    expect(sim.net.memberList().some(m => m.id === "unknown-ghost")).toBe(false);
    expect(sim.net.memberList().some(m => m.id === "removed-member")).toBe(false);
    expect(sim.net.exportState().members.some(m => m.id === "unknown-ghost")).toBe(false);
    expect(sim.net.exportState().members.some(m => m.id === "removed-member")).toBe(false);
  });

  test("refuses state-level and record-level minorSignal", () => {
    const sim = makeMini([
      { id: "sig-state", name: "Ira Signal", age: 25 },
      { id: "sig-record", name: "Jude Signal", age: 25 },
    ]);
    const stateMember = sim.net.member("sig-state");
    stateMember.minorSignal = true;
    stateMember.minor = false;

    Object.assign(sim.members.find(m => m.id === "sig-record")!, { minorSignalAt: sim.clock.now() });

    sim.net.markInterviewAsked("sig-state");
    sim.net.markInterviewAsked("sig-record");

    expect(sim.net.member("sig-state").stage).toBe("new");
    expect(sim.net.member("sig-state").awaiting).toBeUndefined();
    expect(sim.net.member("sig-record").stage).toBe("new");
    expect(sim.net.member("sig-record").awaiting).toBeUndefined();
  });

  test("refuses minorReported", () => {
    const sim = makeMini([{ id: "rep-minor", name: "Kai Report", age: 25 }]);
    const m = sim.net.member("rep-minor");
    m.minorReported = true;
    m.minor = false;

    sim.net.markInterviewAsked("rep-minor");

    expect(m.stage).toBe("new");
    expect(m.awaiting).toBeUndefined();
  });

  test("refuses record-level and state-level ageConflict", () => {
    const sim = makeMini([
      { id: "conflict-rec", name: "Lia Conflict", age: 25 },
      { id: "conflict-state", name: "Milo Conflict", age: 25 },
    ]);
    Object.assign(sim.members.find(m => m.id === "conflict-rec")!, { ageConflict: true });

    const stateMember = sim.net.member("conflict-state");
    stateMember.ageConflict = true;
    stateMember.minor = false;

    sim.net.markInterviewAsked("conflict-rec");
    sim.net.markInterviewAsked("conflict-state");

    expect(sim.net.member("conflict-rec").stage).toBe("new");
    expect(sim.net.member("conflict-rec").awaiting).toBeUndefined();
    expect(stateMember.stage).toBe("new");
    expect(stateMember.awaiting).toBeUndefined();
  });

  test("refuses ageCheckFailed flag and confirmed verify:age:fail facet", () => {
    const sim = makeMini([
      { id: "fail-flag", name: "Nora Flag", age: 25 },
      { id: "fail-facet", name: "Omar Facet", age: 25 },
    ]);
    Object.assign(sim.members.find(m => m.id === "fail-flag")!, { ageCheckFailed: true });
    sim.facets.push(makeFailedAgeFacet("fail-facet", sim.clock.now()));

    sim.net.markInterviewAsked("fail-flag");
    sim.net.markInterviewAsked("fail-facet");

    expect(sim.net.member("fail-flag").stage).toBe("new");
    expect(sim.net.member("fail-flag").awaiting).toBeUndefined();
    expect(sim.net.member("fail-facet").stage).toBe("new");
    expect(sim.net.member("fail-facet").awaiting).toBeUndefined();
  });

  test("refuses optedOut member", () => {
    const sim = makeMini([{ id: "opted-out", name: "Pia Stop", age: 25 }]);
    const m = sim.net.member("opted-out");
    m.optedOut = true;

    sim.net.markInterviewAsked("opted-out");

    expect(m.stage).toBe("new");
    expect(m.awaiting).toBeUndefined();
  });

  test.each(["paused", "restricted"] as const)("refuses accountStatus %s", status => {
    const sim = makeMini([{ id: `acct-${status}`, name: "Quinn Hold", age: 25 }]);
    Object.assign(sim.members.find(m => m.id === `acct-${status}`)!, { accountStatus: status });

    sim.net.markInterviewAsked(`acct-${status}`);

    const m = sim.net.member(`acct-${status}`);
    expect(m.account).toBe(status);
    expect(m.stage).toBe("new");
    expect(m.awaiting).toBeUndefined();
  });

  test("refuses members under trust hold/watch or report hold", () => {
    const sim = makeMini([
      { id: "trust-hold", name: "Rae Hold", age: 25 },
      { id: "trust-watch", name: "Sam Watch", age: 25 },
      { id: "report-hold", name: "Tessa Reported", age: 25 },
      { id: "reporter", name: "Uma Reporter", age: 25 },
    ]);

    sim.net.trust.add("trust-hold", sim.clock.now(), "staff_hold", 6);
    sim.net.trust.add("trust-watch", sim.clock.now(), "staff_hold", 3);
    expect(sim.net.trust.ok("trust-hold")).toBe(false);
    expect(sim.net.trust.ok("trust-watch")).toBe(false);

    const state = sim.net.exportState();
    state.reports = [
      {
        id: "rp-urgent-1",
        kind: "harassment",
        reporterId: "reporter",
        subjectId: "report-hold",
        at: sim.clock.now(),
        status: "open",
        source: "message",
        met: true,
      },
    ];
    sim.net.importState(state);

    sim.net.markInterviewAsked("trust-hold");
    sim.net.markInterviewAsked("trust-watch");
    sim.net.markInterviewAsked("report-hold");

    expect(sim.net.member("trust-hold").stage).toBe("new");
    expect(sim.net.member("trust-hold").awaiting).toBeUndefined();
    expect(sim.net.member("trust-watch").stage).toBe("new");
    expect(sim.net.member("trust-watch").awaiting).toBeUndefined();
    expect(sim.net.member("report-hold").stage).toBe("new");
    expect(sim.net.member("report-hold").awaiting).toBeUndefined();
  });

  test("refuses minors and ageUnknown newcomers", () => {
    const sim = makeMini([
      { id: "minor-17", name: "Tess Minor", age: 17 },
      { id: "age-unknown", name: "Uri Unknown", age: 25 },
    ]);
    const unknownMember = sim.net.member("age-unknown");
    unknownMember.ageUnknown = true;

    sim.net.markInterviewAsked("minor-17");
    sim.net.markInterviewAsked("age-unknown");

    expect(sim.net.member("minor-17").stage).toBe("new");
    expect(sim.net.member("minor-17").awaiting).toBeUndefined();
    expect(unknownMember.stage).toBe("new");
    expect(unknownMember.awaiting).toBeUndefined();
  });

  test("transitions a clean verified adult newcomer from new to q1 awaiting interview", () => {
    const sim = makeMini([{ id: "clean-adult", name: "Vera Adult", age: 25 }]);
    sim.verify("clean-adult");
    Object.assign(sim.members.find(m => m.id === "clean-adult")!, {
      accountStatus: "active",
      ageCheckPassed: true,
    });

    sim.net.markInterviewAsked("clean-adult");

    const m = sim.net.member("clean-adult");
    expect(m.stage).toBe("q1");
    expect(m.awaiting).toEqual({ kind: "interview", at: sim.clock.now() });
  });
});
