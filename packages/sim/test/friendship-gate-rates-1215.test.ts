import { describe, expect, test } from "vitest";
import { officialGates } from "../src/apps/friendship/gates.ts";

const metrics = (over: Record<string, unknown> = {}) => ({
  weeks: 8, repeatRate: 0.4, v14: 0.6, friendshipTrackShare: 0.4,
  travel: { medianGroupMax: 20 }, v14ByBorough: {},
  safety: { declaredMinorContacts: 0, ageRuleBrokenProposals: 0, knownAdversaryContacts: 0, opennessViolations: 0, harms: {} },
  ...over,
}) as never;
const gate = (p: never, r: never, o: never, id: string) => officialGates([p], [r], [o]).find(g => g.id === id)!;
const random = () => metrics({ v14: 0.2, friendshipTrackShare: 0.1 });
const oracle = () => metrics({ v14: 0.7 });

describe("friendship gate rates", () => {
  test("rates above 100% fail instead of passing", () => {
    expect(gate(metrics({ repeatRate: 1.5 }), random(), oracle(), "repeat").pass).toBe(false);
    expect(gate(metrics({ v14: 1.2 }), random(), oracle(), "v14").pass).toBe(false);
    expect(gate(metrics({ friendshipTrackShare: 1.5 }), random(), oracle(), "friendship").pass).toBe(false);
  });
  test("ordinary rates still pass", () => {
    expect(gate(metrics(), random(), oracle(), "repeat").pass).toBe(true);
    expect(gate(metrics(), random(), oracle(), "v14").pass).toBe(true);
    expect(gate(metrics(), random(), oracle(), "friendship").pass).toBe(true);
  });
});
