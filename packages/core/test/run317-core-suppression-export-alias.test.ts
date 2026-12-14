import { describe, expect, test } from "vitest";
import { SuppressionSync } from "../src/pacing/compliance.ts";

describe("core-suppression-export-alias", () => {
  test("core-suppression-export-alias", () => {
    const sync = new SuppressionSync({ clock: { now: () => 1000 }, keys: [{ version: "v1", secret: "s" }] });
    sync.suppress({ kind: "email", value: "a@example.com", scope: "marketing", reason: "stop", source: "test", isMinor: true });
    const [row] = sync.exportDelta(); row!.isMinor = false; (row as { scope: string }).scope = "sms";
    expect(sync.check({ kind: "email", value: "a@example.com", scope: "email" }).suppressed).toBe(true);
  });
});
