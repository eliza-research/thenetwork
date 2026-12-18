import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { TemplateEntropyGuard } from "../src/pacing/compliance.ts";

describe("TemplateEntropyGuard with non-finite options", () => {
  test("NaN options fall back to the defaults and the limit still bites", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const guard = new TemplateEntropyGuard({
      clock, windowMs: NaN, maxHammingDistance: NaN, maxNearDuplicates: 2,
    });
    const text = "your weekly introduction is ready to review today";
    expect(guard.checkAndRecord("scope", text).ok).toBe(true);
    expect(guard.checkAndRecord("scope", text).ok).toBe(true);
    const third = guard.checkAndRecord("scope", text);
    expect(third.ok).toBe(false);
    expect(third.nearDuplicateCount).toBe(2);
  });
  test("a NaN near-duplicate limit does not disable the guard", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const guard = new TemplateEntropyGuard({ clock, maxNearDuplicates: NaN });
    const text = "your weekly introduction is ready to review today";
    let last = guard.checkAndRecord("scope", text);
    for (let i = 0; i < 30 && last.ok; i++) last = guard.checkAndRecord("scope", text);
    expect(last.ok).toBe(false);
  });
});
