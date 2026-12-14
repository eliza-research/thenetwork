import { describe, expect, test } from "vitest";
import { castCoverageSummary } from "../src/journeys/cast.ts";

describe("sim-cast-coverage-unknown-bucket", () => {
  test("sim-cast-coverage-unknown-bucket", () => {
    const cast = [{ ageBucket: "bogus", speakingStyle: "one_word_terse", city: "sf", channels: ["imessage_direct"] }, { ageBucket: "18-24", speakingStyle: "one_word_terse", city: "sf", channels: ["imessage_direct"] }] as never; const summary = castCoverageSummary(cast); expect(summary.total).toBe(2); expect(Object.values(summary.byAgeBucket).every(Number.isFinite)).toBe(true); expect(summary.byAgeBucket["18-24"]).toBe(1); expect("bogus" in summary.byAgeBucket).toBe(false);
  });
});
