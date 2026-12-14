import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-vouch-ring-self-provider", () => {
  test("capital-vouch-ring-self-provider", () => {
    const mk = (id: string, invitee: string) => ({ id, member: "v", category: "vouch", sign: 1, base: 10, t: 1000, provenance: { counterparts: [invitee], confirmedBy: ["v"] } }); expect(detectGaming([mk("1", "i1"), mk("2", "i2")] as never, 2000).filter(f => f.kind === "vouch_ring")).toEqual([]);
    const mk2 = (id: string, invitee: string) => ({ id, member: "v", category: "vouch", sign: 1, base: 10, t: 1000, provenance: { counterparts: [invitee], confirmedBy: ["p"] } }); expect(detectGaming([mk2("1", "i1"), mk2("2", "i2")] as never, 2000).some(f => f.kind === "vouch_ring")).toBe(true);
  });
});
