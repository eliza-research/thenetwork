import { describe, expect, test } from "vitest";
import { SuppressionSync } from "../src/pacing/compliance.ts";

describe("core-suppression-scope-case", () => {
  test("core-suppression-scope-case", () => {
    { const sync = new SuppressionSync({ clock: { now: () => 1 }, keys: [{ version: "v1", secret: "s" }] }); sync.suppress({ kind: "email", value: "a@example.com", scope: " SMS " as never, reason: "stop", source: "test" }); expect(sync.check({ kind: "email", value: "a@example.com", scope: "sms" }).suppressed).toBe(true); }
    { const sync = new SuppressionSync({ clock: { now: () => 1 }, keys: [{ version: "v1", secret: "s" }] }); sync.suppress({ kind: "email", value: "a@example.com", scope: "sms", reason: "stop", source: "test" }); expect(sync.check({ kind: "email", value: "a@example.com", scope: "email" }).suppressed).toBe(false); }
  });
});
