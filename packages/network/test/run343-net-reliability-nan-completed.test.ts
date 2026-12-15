import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

describe("net-reliability-nan-completed", () => {
  test("net-reliability-nan-completed", () => {
    const clean = recordReliabilityChange({ strikes: 2, completedSinceLastNoShow: Number.NaN, provisionalNoShow: true } as never, "clean_attendance");
    expect(clean.completedSinceLastNoShow).toBe(1);
    const confirmed = recordReliabilityChange({ strikes: 0, noShows: Number.NaN, completedSinceLastNoShow: 0 } as never, "confirmed_no_show");
    expect(confirmed.noShows).toBe(1);
    expect(recordReliabilityChange({ strikes: 0, lateCancels4h: Number.NaN, completedSinceLastNoShow: 0 } as never, "late_cancel_4h").lateCancels4h).toBe(1);
    expect(recordReliabilityChange({ strikes: 0, lateCancels24h: Number.NaN, completedSinceLastNoShow: 0 } as never, "late_cancel_24h").lateCancels24h).toBe(1);
    expect(recordReliabilityChange({ strikes: 0, lateArrivals: Number.NaN, completedSinceLastNoShow: 0 } as never, "late_arrival").lateArrivals).toBe(1);
    expect(recordReliabilityChange({ strikes: 0, ghostAfterYes: Number.NaN, completedSinceLastNoShow: 0 } as never, "ghost_after_yes").ghostAfterYes).toBe(1);
  });
});
