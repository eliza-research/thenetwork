import { describe, expect, test } from "vitest";
import { normalizeContactValue, SuppressionSync } from "../src/pacing/index.ts";
import { SimClock } from "../src/clock.ts";

describe("handle suppression normalization", () => {
  test("a colon in the handle or platform cannot collide with the platform separator", () => {
    expect(normalizeContactValue("handle", "b", "a")).toBe("a:b");
    expect(normalizeContactValue("handle", "a:b")).toBeNull();
    expect(normalizeContactValue("handle", "c", "a:b")).toBeNull();
    expect(normalizeContactValue("handle", "@B", "A")).toBe("a:b");
  });

  test("an ambiguous handle fails closed in suppression checks", () => {
    const sync = new SuppressionSync({
      clock: new SimClock(1_000_000),
      keys: [{ version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" }],
    });
    expect(sync.suppress({ kind: "handle", value: "b", platform: "a", scope: "global", reason: "stop", source: "test" })).not.toBeNull();
    expect(sync.check({ kind: "handle", value: "b", platform: "a" }).suppressed).toBe(true);
    const ambiguous = sync.check({ kind: "handle", value: "a:b" });
    expect(ambiguous.suppressed).toBe(true);
    expect(ambiguous.failClosed).toBe(true);
  });
});
