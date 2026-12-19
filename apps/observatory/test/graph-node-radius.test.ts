import { describe, expect, test } from "vitest";
import { nodeRadius } from "../web/graph.ts";
import type { ObsMember } from "../src/types.ts";

const member = (counters: ObsMember["counters"]) => ({ counters }) as ObsMember;

describe("graph node radius", () => {
  test("impossible counters still give the finite base radius", () => {
    expect(nodeRadius(member({ meetings: -4, accepted: 0, proposals: 0 } as ObsMember["counters"]))).toBe(2.6);
    expect(nodeRadius(member({ meetings: Number.NaN, accepted: 1, proposals: 0 } as ObsMember["counters"]))).toBe(2.6);
  });
  test("real activity still grows the radius, capped", () => {
    const busy = nodeRadius(member({ meetings: 2, accepted: 1, proposals: 5 } as ObsMember["counters"]));
    expect(busy).toBeGreaterThan(2.6);
    expect(nodeRadius(member({ meetings: 999, accepted: 999, proposals: 999 } as ObsMember["counters"]))).toBe(7.6);
  });
});
