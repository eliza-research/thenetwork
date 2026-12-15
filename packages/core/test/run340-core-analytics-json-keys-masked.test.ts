import { describe, expect, test } from "vitest";
import { exportScrubbedJson } from "../src/analytics/engine.ts";

describe("core-analytics-json-keys-masked", () => {
  test("core-analytics-json-keys-masked", () => {
    const out = exportScrubbedJson({ metric: "events", granularity: "day", groupBy: ["city"], kFloor: 5, rows: [{ bucket: "2026-12-15", dimensions: { "a@example.com": "nyc" }, value: 9, sampleCount: 9, suppressed: false }] } as never); expect(out).not.toContain("a@example.com"); expect(out).toContain("[email]");
    expect(out).toContain("nyc");
  });
});
