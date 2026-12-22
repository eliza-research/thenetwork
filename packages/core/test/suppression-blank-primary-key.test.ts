import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { SuppressionSync } from "../src/pacing/index.ts";

describe("SuppressionSync with a blank primary key", () => {
  test("records under the first usable key so check does not fail open", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 23, 3, 0, 0));
    const sync = new SuppressionSync({
      clock,
      keys: [
        { version: "v2", secret: "   " },
        { version: "v1", secret: "rotation-secret" },
      ],
    });

    const record = sync.suppress({
      kind: "email",
      value: "Person@Example.com",
      scope: "global",
      reason: "opt_out",
      source: "test",
    });

    expect(record).not.toBeNull();
    expect(record?.hash.startsWith("v1:")).toBe(true);
    expect(
      sync.check({ kind: "email", value: "person@example.com", scope: "marketing" }),
    ).toMatchObject({ suppressed: true, failClosed: false });
  });

  test("still returns null when no key is usable", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 23, 3, 0, 0));
    const sync = new SuppressionSync({
      clock,
      keys: [{ version: " ", secret: "secret" }],
    });

    expect(
      sync.suppress({
        kind: "email",
        value: "person@example.com",
        scope: "global",
        reason: "opt_out",
        source: "test",
      }),
    ).toBeNull();
    expect(sync.check({ kind: "email", value: "person@example.com" })).toMatchObject({
      suppressed: true,
      failClosed: true,
    });
  });
});
