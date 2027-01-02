import { describe, expect, test } from "vitest";
import { friendshipPack } from "@thenetwork/engine";
import type { Scored } from "@thenetwork/engine/src/scoring.ts";
import { withVouchingPack } from "../service/packs.ts";
import type { MemberVouchAccess } from "../src/vouching-modes.ts";

describe("withVouchingPack priority boost", () => {
  test("averages over every participant, counting a participant with no vouch access as zero", () => {
    const access = new Map<string, MemberVouchAccess>([
      ["m_host", { mode: "soft_priority_vouch", memberId: "m_host", canEnterMatching: true, tier: "seed", priorityBoost: 35, requiresVouch: false, requiresVerification: false, activeVoucherIds: [], reason: "seed" }],
    ]);
    const pack = withVouchingPack(friendshipPack, { mode: "soft_priority_vouch", accessOf: id => access.get(id) });
    const world = { get: () => undefined } as never;
    const scored = { c: { participants: ["m_host", "m_open"] } } as unknown as Scored;
    // m_open has no vouch access row (boost 0), so the participant average is
    // (35 + 0) / 2 = 17.5, rounded to 18 per-mille -- not the seed's full 35.
    expect(pack.selection.priority!(world, [[scored, 0]], {} as never).get(scored)).toBe(18);
  });
});
