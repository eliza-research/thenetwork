import { describe, expect, test } from "vitest";
import { TemplateEntropyGuard } from "../src/pacing/compliance.ts";

describe("template entropy guard non-finite inputs", () => {
  test("a NaN window does not let identical templates through forever", () => {
    const guard = new TemplateEntropyGuard({
      clock: { now: () => 1_000_000 },
      windowMs: NaN,
      maxHammingDistance: NaN,
      maxNearDuplicates: 1,
    });
    const text = "hello world this is a template message for you";
    expect(guard.checkAndRecord("scope", text).ok).toBe(true);
    expect(guard.checkAndRecord("scope", text).ok).toBe(false);
  });

  test("a non-finite clock fails closed", () => {
    const guard = new TemplateEntropyGuard({ clock: { now: () => NaN } });
    expect(guard.checkAndRecord("scope", "hello world this is a template").ok).toBe(false);
  });
});
