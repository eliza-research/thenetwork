import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-detect-vouch-provider-invitee", () => {
  test("capital-detect-vouch-provider-invitee", () => {
    const ev = (id: string, member: string, t: number) => ({ id, t, member, category: "vouch", sign: 1, base: 1, provenance: { counterparts: ["x"], confirmedBy: ["x"] } }); const flags = detectGaming([ev("v1", "a", 1), ev("v2", "b", 2)] as never, 10); expect(flags.filter((f) => f.kind === "vouch_ring")).toHaveLength(0);
    const ev2 = (id: string, member: string, invitee: string, t: number) => ({ id, t, member, category: "vouch", sign: 1, base: 1, provenance: { counterparts: [invitee], confirmedBy: ["p1"] } }); const flags2 = detectGaming([ev2("v1", "a", "x", 1), ev2("v2", "a", "y", 2)] as never, 10); expect(flags2.filter((f) => f.kind === "vouch_ring")).toHaveLength(1);
  });
});
