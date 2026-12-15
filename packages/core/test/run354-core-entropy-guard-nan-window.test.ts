import { describe, expect, test } from "vitest";
import { TemplateEntropyGuard } from "../src/pacing/compliance.ts";

describe("core-entropy-guard-nan-window", () => {
  test("core-entropy-guard-nan-window", () => {
    { let now = 1000; const guard = new TemplateEntropyGuard({ clock: { now: () => now }, windowMs: NaN, maxNearDuplicates: 2 } as never); const text = "same template text here"; expect(guard.checkAndRecord("s", text).ok).toBe(true); now = 2000; expect(guard.checkAndRecord("s", text).ok).toBe(true); now = 3000; expect(guard.checkAndRecord("s", text).ok).toBe(false); }
    { let now = 1000; const guard = new TemplateEntropyGuard({ clock: { now: () => now }, windowMs: 60000, maxNearDuplicates: 2 }); const text = "same template text here"; expect(guard.checkAndRecord("s", text).ok).toBe(true); now = 2000; expect(guard.checkAndRecord("s", text).nearDuplicateCount).toBe(1); }
  });
});
