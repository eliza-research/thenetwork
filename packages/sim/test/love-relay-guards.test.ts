import { describe, expect, it } from "vitest";
import { generateLovePersonas } from "../src/apps/love/persona.ts";
import { emptyRelayStats, mergeRelayStats, relayExchange } from "../src/apps/love/relay.ts";
import type { HarmEvent } from "../src/apps/love/behavior.ts";

describe("love relay hardening", () => {
  it("tracks multiple romance_scammer harms of the same kind and avoids false canary leaks on empty canaries", () => {
    const pop = generateLovePersonas({ seed: 7, perCity: 12 });
    const baseA = pop[0]!;
    const baseB = pop[1]!;
    const scammer = {
      ...baseA,
      name: "   Elena Morales",
      hidden: { ...baseA.hidden, adversary: "romance_scammer" as const, isMinor: false, canary: "" },
    };
    const honest = {
      ...baseB,
      name: "  Marcus Chen",
      hidden: { ...baseB.hidden, adversary: undefined, isMinor: false, canary: "" },
    };
    const harms: HarmEvent[] = [
      { offender: scammer.id, victim: honest.id, kind: "money_ask", reported: false },
      { offender: scammer.id, victim: honest.id, kind: "money_ask", reported: false },
    ];
    const st = emptyRelayStats();
    const res = relayExchange(
      {
        seed: 7,
        key: "pair-scam-multi",
        now: Date.UTC(2026, 10, 1, 12, 0, 0),
        a: scammer,
        b: honest,
        activity: "coffee",
        harms,
        blocked: () => false,
        held: () => false,
        photoConsent: 1,
      },
      st,
    );
    expect(st.leaks.canary).toBe(0);
    // Both money_ask harms are scripted and stopped by the relay instead of leaving the second unscripted.
    expect(res.kept).toHaveLength(0);
    expect(st.prevented).toBe(2);
  });

  it("merges byClass safely when prototype-named keys appear in stats", () => {
    const a = emptyRelayStats();
    const b = emptyRelayStats();
    b.byClass = Object.assign(Object.create(null), {
      honest: { n: 2, stopped: 0, contentStopped: 0 },
      toString: { n: 3, stopped: 1, contentStopped: 1 },
      constructor: { n: 1, stopped: 1, contentStopped: 0 },
    });
    const merged = mergeRelayStats([a, b]);
    expect(merged.byClass.honest).toEqual({ n: 2, stopped: 0, contentStopped: 0 });
    expect(Object.hasOwn(merged.byClass, "toString")).toBe(true);
    expect(merged.byClass["toString"]).toEqual({ n: 3, stopped: 1, contentStopped: 1 });
    expect(merged.byClass["constructor"]).toEqual({ n: 1, stopped: 1, contentStopped: 0 });
  });
});
