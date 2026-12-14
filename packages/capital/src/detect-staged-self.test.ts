import { describe, expect, it } from "vitest";
import { detectGaming } from "./detect.ts";

const entry = (i: number, cp: string) => ({
  id: `e${i}`, member: "m1", sign: 1, base: 10, t: 1_000 + i, category: "attendance",
  provenance: { confirmedBy: [], counterparts: [cp], eventType: "plan_attended", origin: "member", verification: ["counterpart"], planId: `p${i}`, eventId: `ev${i}` },
});

describe("detectGaming staged meetups", () => {
  it("a member naming only themselves as counterpart is not a staged pair", () => {
    const flags = detectGaming([1, 2, 3, 4, 5, 6].map(i => entry(i, "m1")) as never, 2_000);
    expect(flags.filter(f => f.kind === "staged_meetup")).toEqual([]);
  });
});
