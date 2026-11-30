import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import {
  complianceTierOf,
  evaluateComplianceGate,
  SuppressionSync,
  type ComplianceMode,
} from "../src/pacing/compliance.ts";

describe("Compliance gate and SuppressionSync guards", () => {
  test("fails closed on unknown runtime compliance modes and prototype keys", () => {
    for (const badMode of ["unknown_mode", "toString", "constructor"] as unknown as ComplianceMode[]) {
      expect(complianceTierOf(badMode)).toBe("RED");
      const decision = evaluateComplianceGate({ mode: badMode, env: "production" });
      expect(decision.allowed).toBe(false);
      expect(decision.tier).toBe("RED");
      expect(decision.code).toBe("unknown_compliance_mode");
    }
  });

  test("preserves distinct non-global suppression scopes across suppress and mergeDelta", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 18, 0, 0));
    const key = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };

    const syncA = new SuppressionSync({ clock, keys: [key] });
    syncA.suppress({
      kind: "phone",
      value: "(212) 555-0144",
      scope: "sms",
      reason: "stop_keyword",
      source: "blooio_webhook",
    });

    clock.advance(5_000);
    syncA.suppress({
      kind: "phone",
      value: "+12125550144",
      scope: "marketing",
      reason: "unsubscribe",
      source: "email_footer",
    });

    // Both scopes must remain suppressed; adding marketing must not drop sms.
    expect(syncA.check({ kind: "phone", value: "+12125550144", scope: "sms" }).suppressed).toBe(true);
    expect(syncA.check({ kind: "phone", value: "+12125550144", scope: "marketing" }).suppressed).toBe(true);
    expect(syncA.check({ kind: "phone", value: "+12125550144", scope: "social" }).suppressed).toBe(false);

    // Syncing both deltas into a second node must preserve both scopes.
    const syncB = new SuppressionSync({ clock, keys: [key] });
    syncB.mergeDelta(syncA.exportDelta(0));
    expect(syncB.check({ kind: "phone", value: "+12125550144", scope: "sms" }).suppressed).toBe(true);
    expect(syncB.check({ kind: "phone", value: "+12125550144", scope: "marketing" }).suppressed).toBe(true);
  });

  test("keeps minor protection monotonic and idempotent when older non-minor deltas replay", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 30, 18, 0, 0));
    const key = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };

    const stalePeer = new SuppressionSync({ clock, keys: [key] });
    stalePeer.suppress({
      kind: "email",
      value: "person@example.com",
      scope: "marketing",
      reason: "unsub",
      source: "old_source",
      isMinor: false,
    });
    const staleDelta = stalePeer.exportDelta(0);

    clock.advance(60_000);
    const local = new SuppressionSync({ clock, keys: [key] });
    local.suppress({
      kind: "email",
      value: "person@example.com",
      scope: "marketing",
      reason: "minor_detected",
      source: "age_gate",
      isMinor: true,
    });

    // Replaying an older non-minor record must not overwrite reason/source or report applied > 0.
    expect(local.mergeDelta(staleDelta)).toBe(0);
    const hit = local.check({ kind: "email", value: "person@example.com", scope: "sms" });
    expect(hit.suppressed).toBe(true);
    expect(hit.record?.isMinor).toBe(true);
    expect(hit.record?.reason).toBe("minor_detected");
    expect(hit.record?.source).toBe("age_gate");
  });
});
