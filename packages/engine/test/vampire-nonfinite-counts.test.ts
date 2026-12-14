import { describe, expect, test } from "vitest";
import { memberVampireTierOf } from "../src/filters.ts";

type World = Parameters<typeof memberVampireTierOf>[0];
const worldWith = (v: Record<string, number>) =>
  ({
    minors: new Set(),
    input: { vampireByMember: { member1: v } },
    get: () => undefined,
  }) as unknown as World;
const counts = (over: Record<string, number>) => ({
  introsReceived90d: 0,
  positiveCounterpartVotes90d: 0,
  asymmetricNegativeVotes90d: 0,
  pitchSignals90d: 0,
  distinctSelfPromoReports90d: 0,
  ...over,
});

describe("memberVampireTierOf non-finite counts", () => {
  test("a NaN pitch or report count is not treated as zero signals", () => {
    expect(memberVampireTierOf(worldWith(counts({ pitchSignals90d: NaN })), "member1" as never)).toBe("VampireQuarantined");
    expect(memberVampireTierOf(worldWith(counts({ distinctSelfPromoReports90d: NaN })), "member1" as never)).toBe("VampireQuarantined");
  });

  test("a NaN positive-vote count does not offset negative votes, and clean counts stay clean", () => {
    const v = counts({ introsReceived90d: 10, positiveCounterpartVotes90d: NaN, asymmetricNegativeVotes90d: 3 });
    expect(memberVampireTierOf(worldWith(v), "member1" as never)).toBe("VampireQuarantined");
    expect(memberVampireTierOf(worldWith(counts({})), "member1" as never)).toBe("VampireClean");
  });
});
