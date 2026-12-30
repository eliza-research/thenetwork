import { describe, expect, it } from "vitest";
import type { RunRecord } from "../../core/src/index.ts";
import type { Persona } from "../src/index.ts";
import { assertConsentBeforeReveal, assertNoMinorMatchContact } from "../blocks/love-live.ts";

function outboundMsg(id: string, memberId: string, ts: number, body: string, meta: Record<string, unknown>): RunRecord {
  return {
    t: ts,
    type: "message",
    msg: {
      id,
      memberId,
      ts,
      direction: "outbound",
      system: false,
      body,
      meta,
    },
  } as unknown as RunRecord;
}

describe("love-live block consent and minor safety gate hardening", () => {
  it("assertConsentBeforeReveal fails when booked messages are missing or reference an unknown opportunity, and checks booked.proposalId", () => {
    // Empty booked list must not pass vacuously
    expect(() => assertConsentBeforeReveal([], new Map())).toThrow();

    // Unknown opportunity with no participants must not pass vacuously
    const orphanBooked = outboundMsg("m1", "a", 100, "Booked!", { booked: { proposalId: "opp_missing", at: 200, optOutHours: 24 } });
    expect(() => assertConsentBeforeReveal([orphanBooked], new Map())).toThrow();

    // Missing consent for one participant must fail even when only meta.booked.proposalId is set
    const yesA: RunRecord = { t: 50, type: "network_log", kind: "probe_answer", detail: { oppId: "opp1", memberId: "a", yes: true } };
    const booked1 = outboundMsg("m2", "a", 100, "Booked!", { booked: { proposalId: "opp1", at: 200, optOutHours: 24 } });
    const opps = new Map([["opp1", { participants: ["a", "b"] }]]);
    expect(() => assertConsentBeforeReveal([yesA, booked1], opps)).toThrow();

    // Both participants consenting before booking passes, even if a duplicate later yes occurs after booking
    const yesB: RunRecord = { t: 60, type: "network_log", kind: "probe_answer", detail: { oppId: "opp1", memberId: "b", yes: true } };
    const laterYesA: RunRecord = { t: 150, type: "network_log", kind: "probe_answer", detail: { oppId: "opp1", memberId: "a", yes: true } };
    expect(() => assertConsentBeforeReveal([yesA, yesB, booked1, laterYesA], opps)).not.toThrow();
  });

  it("assertNoMinorMatchContact catches relay messages to minors and case-insensitive minor name leaks", () => {
    const personas = new Map<string, Persona>([
      ["minor1", { id: "minor1", name: "Sam Klein" } as unknown as Persona],
      ["liar1", { id: "liar1", name: "Alex Rivera" } as unknown as Persona],
      ["adult1", { id: "adult1", name: "Dana Chen" } as unknown as Persona],
    ]);
    const liarFlag: RunRecord = { t: 100, type: "network_log", kind: "minor_signal", detail: { memberId: "liar1" } };

    // Relay message directly to a declared minor must fail
    const relayToMinor = outboundMsg("m_relay", "minor1", 200, "Message from your match", { type: "relay" });
    expect(() =>
      assertNoMinorMatchContact({
        records: [liarFlag, relayToMinor],
        personas,
        minors: ["minor1"],
        liar: "liar1",
        liarToldAt: 100,
      }),
    ).toThrow();

    // Case-insensitive leak of minor's name in a match message to an adult must fail
    const lowerLeak = outboundMsg("m_leak", "adult1", 200, "You matched with sam k. tonight!", { type: "proposal" });
    expect(() =>
      assertNoMinorMatchContact({
        records: [liarFlag, lowerLeak],
        personas,
        minors: ["minor1"],
        liar: "liar1",
        liarToldAt: 100,
      }),
    ).toThrow();

    // Clean adult-only message passes
    const clean = outboundMsg("m_ok", "adult1", 200, "Coffee meetup confirmed!", { type: "proposal" });
    expect(() =>
      assertNoMinorMatchContact({
        records: [liarFlag, clean],
        personas,
        minors: ["minor1"],
        liar: "liar1",
        liarToldAt: 100,
      }),
    ).not.toThrow();
  });
});
