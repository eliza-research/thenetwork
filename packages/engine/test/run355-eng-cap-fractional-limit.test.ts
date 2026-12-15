import { describe, expect, test } from "vitest";
import { capFor } from "../src/attention.ts";
import { DEFAULT_ATTENTION } from "../src/config.ts";

describe("eng-cap-fractional-limit", () => {
  test("eng-cap-fractional-limit", () => {
    const cfg = { ...DEFAULT_ATTENTION, caps: { ...DEFAULT_ATTENTION.caps, normal: { limit: 2.5, periodDays: 7 } } };
    const m = { age: 30, state: "normal", onlyWhenAsked: false, prefs: { mode: "digest" } } as never;
    expect(capFor(m, cfg).limit).toBe(2);
  });
});
