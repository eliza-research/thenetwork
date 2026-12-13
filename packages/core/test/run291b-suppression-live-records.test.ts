import { describe, expect, it } from "vitest";
import { SuppressionSync } from "../src/pacing/compliance.ts";

describe("SuppressionSync record copies", () => {
  it("mutating handed-out records does not rewrite stored suppression", () => {
    const sync = new SuppressionSync({ clock: { now: () => 1000 }, keys: [{ version: "v1", secret: "s3cret-value" }] });
    const rec = sync.suppress({ kind: "email", value: "maya@example.com", scope: "global", reason: "stop", source: "test", isMinor: true });
    expect(rec).not.toBeNull();
    rec!.isMinor = false;
    const exported = sync.exportDelta();
    exported[0]!.isMinor = false;
    const checked = sync.check({ kind: "email", value: "maya@example.com", scope: "sms" });
    expect(checked.suppressed).toBe(true);
    expect(checked.record?.isMinor).toBe(true);
    expect(sync.exportDelta()[0]?.isMinor).toBe(true);
  });
});
