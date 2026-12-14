import { describe, expect, test } from "vitest";
import { castCoverageSummary } from "../src/journeys/cast.ts";

describe("sim-cast-coverage-duplicate-channel", () => {
  test("sim-cast-coverage-duplicate-channel", () => {
    const cast = [{ ageBucket: "25-39", speakingStyle: "genz_slang", city: "sf", channels: ["imessage_direct", "imessage_direct", "external_event"] }] as never;
    const summary = castCoverageSummary(cast);
    expect(summary.byChannel.imessage_direct).toBe(1);
    expect(summary.byChannel.external_event).toBe(1);
    expect(summary.total).toBe(1);
  });
});
