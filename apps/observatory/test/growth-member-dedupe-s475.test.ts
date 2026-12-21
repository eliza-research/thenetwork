import { describe, expect, test } from "vitest";
import { growthStats } from "../src/health.ts";

describe("growthStats members", () => {
  test("the same member listed twice counts once", () => {
    const m = { id: "m1", joined: true, declined: false };
    const out = growthStats({ members: [m, { ...m }], opps: [], requests: [], invitees: new Set(), invitesSent: 0, growthAsks: 0, inviters: 0 } as never);
    expect(out.seed.members).toBe(1);
    expect(out.seed.joined).toBe(1);
  });
});
