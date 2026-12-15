import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("cap-detect-staged-unknown-origin", () => {
  test("cap-detect-staged-unknown-origin", () => {
    const entry = (i: number, origin: unknown) => ({ id: `e${i}`, member: "a", t: 1000 + i, category: "attendance", sign: 1, amount: 2, base: 2, multiplier: 1, provenance: { eventId: `ev${i}`, eventType: "plan_attended", counterparts: ["b"], confirmedBy: ["b"], outcome: "attended", planId: `p${i}`, origin, verification: ["counterpart"] } }) as never;
    const unknown = Array.from({ length: 6 }, (_, i) => entry(i, undefined));
    expect(detectGaming(unknown, 2000).filter(f => f.kind === "staged_meetup")).toEqual([]);
    const chosen = Array.from({ length: 6 }, (_, i) => entry(i, "member"));
    expect(detectGaming(chosen, 2000).filter(f => f.kind === "staged_meetup").length).toBe(1);
  });
});
