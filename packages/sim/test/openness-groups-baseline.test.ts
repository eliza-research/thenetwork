import { describe, expect, test } from "vitest";
import { opennessGroups } from "../src/apps/friends/gates.ts";
import type { FriendsMetrics } from "../src/apps/friends/metrics.ts";

const metrics = (proposedByOpenness: FriendsMetrics["proposedByOpenness"]) =>
  [{ proposedByOpenness }] as unknown as FriendsMetrics[];

describe("opennessGroups baseline", () => {
  test("an empty anyone group is no baseline and does not pass the gate", () => {
    expect(opennessGroups(metrics({
      anyone: { n: 0, share: 0 },
      "women only": { n: 10, share: 0.5 },
      "men only": { n: 10, share: 0.5 },
    })).pass).toBe(false);
    expect(opennessGroups(metrics({
      "women only": { n: 10, share: 0.5 },
      "men only": { n: 10, share: 0.5 },
    })).pass).toBe(false);
    expect(opennessGroups([]).pass).toBe(false);
  });

  test("a real baseline still passes and fails on the lowest group", () => {
    expect(opennessGroups(metrics({
      anyone: { n: 10, share: 0.5 },
      "women only": { n: 10, share: 0.45 },
      "men only": { n: 10, share: 0.41 },
    })).pass).toBe(true);
    expect(opennessGroups(metrics({
      anyone: { n: 10, share: 0.5 },
      "women only": { n: 10, share: 0.3 },
      "men only": { n: 10, share: 0.45 },
    })).pass).toBe(false);
  });
});
