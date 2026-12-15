import { describe, expect, test } from "vitest";
import { timeOptionsPhrase } from "../src/attention.ts";

describe("eng-time-options-duplicate", () => {
  test("eng-time-options-duplicate", () => {
    const t = Date.UTC(2026, 0, 3, 15, 0);
    expect(timeOptionsPhrase([{ start: t, end: t + 3600000 }, { start: t, end: t + 7200000 }], "UTC")).not.toContain(" or ");
    expect(timeOptionsPhrase([{ start: t, end: t + 3600000 }, { start: t + 86400000, end: t + 90000000 }], "UTC")).toContain(" or ");
  });
});
