import { describe, expect, test } from "vitest";
import { reliabilityRawStrikes } from "../src/reliability-decay.ts";

const evidence = (noShows: number) => ({ noShows, completedSinceLastNoShow: 0 });

describe("reliabilityRawStrikes", () => {
  test("fractional noShows is rounded like the other evidence counts", () => {
    expect(reliabilityRawStrikes(evidence(1.4))).toBe(reliabilityRawStrikes(evidence(1)));
    expect(Number.isInteger(reliabilityRawStrikes(evidence(2.5)))).toBe(true);
  });
  test("whole counts unchanged", () => {
    expect(reliabilityRawStrikes(evidence(0))).toBe(0);
    expect(reliabilityRawStrikes(evidence(2))).toBe(5);
  });
});
