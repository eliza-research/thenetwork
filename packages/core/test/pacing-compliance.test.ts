import { describe, expect, test } from "vitest";
import { SimClock, HOUR, MINUTE, DAY } from "../src/clock.ts";
import { Rng } from "../src/rng.ts";
import {
  AimdController,
  applyQuietHoursSpread,
  buildHierarchySpecs,
  DEFAULT_QUIET_SPREAD_WINDOW_MS,
  decorrelatedJitterDelayMs,
  complianceTierOf,
  evaluateComplianceGate,
  fullJitterDelayMs,
  hammingDistance64,
  HierarchicalGcraLimiter,
  lintComplianceCopy,
  MultiSignalCircuitBreaker,
  normalizeContactValue,
  parseRetryAfterHeader,
  poissonSpacingMs,
  quietHoursSpreadOffsetMs,
  simHash64,
  SuppressionSync,
  TemplateEntropyGuard,
  versionedContactHmac,
} from "../src/pacing/index.ts";

describe("HierarchicalGcraLimiter", () => {
  test("enforces all 5 hierarchy levels with all-or-nothing reservation", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const limiter = new HierarchicalGcraLimiter({ clock });

    const specs = buildHierarchySpecs({
      org: { key: "eliza", limit: 100, windowMs: HOUR, burst: 5 },
      platform: { key: "resend", limit: 50, windowMs: HOUR, burst: 3 },
      account: { key: "partners.ntwrk.party", limit: 20, windowMs: HOUR, burst: 2 },
      campaign: { key: "nyc-launch", limit: 10, windowMs: HOUR, burst: 1 },
      recipient: { key: "v1:abc", limit: 1, windowMs: HOUR, burst: 0 },
    });

    const first = limiter.tryReserve(specs);
    expect(first.allowed).toBe(true);
    expect(first.retryAfterMs).toBe(0);

    const beforeDenied = limiter.snapshot();
    const second = limiter.tryReserve(specs);
    expect(second.allowed).toBe(false);
    expect(second.blockedLevel).toBe("recipient");
    expect(second.blockedKey).toBe("recipient:v1:abc");
    expect(second.retryAfterMs).toBeGreaterThan(0);
    expect(limiter.snapshot()).toEqual(beforeDenied);

    clock.advance(HOUR);
    const third = limiter.tryReserve(specs);
    expect(third.allowed).toBe(true);
  });

  test("blocks at org ceiling without consuming recipient or campaign tokens", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const limiter = new HierarchicalGcraLimiter({ clock });

    const makeSpecs = (recipient: string) =>
      buildHierarchySpecs({
        org: { key: "global", limit: 1, windowMs: MINUTE, burst: 0 },
        platform: { key: "twilio", limit: 10, windowMs: MINUTE, burst: 2 },
        account: { key: "line-1", limit: 10, windowMs: MINUTE, burst: 2 },
        campaign: { key: "camp-a", limit: 10, windowMs: MINUTE, burst: 2 },
        recipient: { key: recipient, limit: 5, windowMs: MINUTE, burst: 1 },
      });

    expect(limiter.tryReserve(makeSpecs("r1")).allowed).toBe(true);
    const blocked = limiter.tryReserve(makeSpecs("r2"));
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockedLevel).toBe("org");
    expect(limiter.snapshot()["recipient:r2"]).toBeUndefined();
  });

  test("snapshots, restores, and prunes idle keys", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const limiter = new HierarchicalGcraLimiter({ clock });
    const specs = buildHierarchySpecs({
      account: { key: "acct-1", limit: 5, windowMs: MINUTE, burst: 1 },
    });
    expect(limiter.tryReserve(specs).allowed).toBe(true);
    const snap = limiter.snapshot();

    const restored = new HierarchicalGcraLimiter({ clock, initialTats: snap });
    expect(restored.snapshot()).toEqual(snap);

    clock.advance(2 * DAY);
    expect(restored.prune(DAY)).toBe(1);
    expect(restored.snapshot()).toEqual({});
  });

  test("preserves remaining pacing window across backward clock steps without spurious lockout", () => {
    let now = Date.UTC(2026, 10, 27, 18, 5, 0);
    const limiter = new HierarchicalGcraLimiter({ clock: { now: () => now } });
    const specs = buildHierarchySpecs({
      platform: { key: "route:api_global", limit: 600, windowMs: MINUTE, burst: 10 },
    });
    expect(limiter.tryReserve(specs).allowed).toBe(true);
    now = Date.UTC(2026, 10, 27, 18, 0, 0);
    expect(limiter.tryReserve(specs).allowed).toBe(true);
  });
});

describe("AimdController", () => {
  test("increases additively when healthy and cuts multiplicatively on 429/5xx/low headroom", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const aimd = new AimdController({
      clock,
      config: {
        minConcurrency: 1,
        maxConcurrency: 10,
        initialConcurrency: 4,
        healthyWindow: 3,
        baselineLatencyMs: 500,
      },
    });

    for (let i = 0; i < 3; i += 1) {
      aimd.record({ ok: true, status: 200, latencyMs: 200 });
    }
    expect(aimd.snapshot().concurrency).toBe(5);

    aimd.record({ ok: false, status: 429, retryAfterHeader: "12" });
    expect(aimd.snapshot().concurrency).toBe(2);
    expect(aimd.canDispatch().allowed).toBe(false);
    expect(aimd.canDispatch().waitMs).toBe(12_000);

    clock.advance(12_000);
    expect(aimd.canDispatch().allowed).toBe(true);

    aimd.record({
      ok: true,
      status: 200,
      latencyMs: 200,
      rateLimitRemaining: 1,
      rateLimitLimit: 100,
    });
    expect(aimd.snapshot().concurrency).toBe(1);
  });

  test("parses numeric and HTTP-date Retry-After headers", () => {
    const now = Date.UTC(2026, 10, 27, 12, 0, 0);
    expect(parseRetryAfterHeader("45", now)).toBe(45_000);
    expect(parseRetryAfterHeader(new Date(now + 30_000).toUTCString(), now)).toBe(30_000);
    expect(parseRetryAfterHeader("invalid", now)).toBeUndefined();
  });
});

describe("MultiSignalCircuitBreaker", () => {
  test("opens on consecutive 5xx and closes after half-open probes succeed", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const breaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "resend:partners.ntwrk.party",
      thresholds: {
        consecutiveServerErrors: 3,
        baseCooldownMs: 30_000,
        halfOpenProbesRequired: 2,
      },
    });

    breaker.recordDelivery({ ok: false, status: 503 });
    breaker.recordDelivery({ ok: false, status: 503 });
    expect(breaker.canDispatch().allowed).toBe(true);
    breaker.recordDelivery({ ok: false, status: 502 });
    expect(breaker.snapshot().state).toBe("open");
    expect(breaker.canDispatch().allowed).toBe(false);

    clock.advance(30_000);
    const probe1 = breaker.canDispatch();
    expect(probe1.allowed).toBe(true);
    expect(probe1.state).toBe("half_open");
    expect(breaker.canDispatch().allowed).toBe(false);

    breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe1.probeGrant });
    expect(breaker.snapshot().state).toBe("half_open");
    const probe2 = breaker.canDispatch();
    expect(probe2.allowed).toBe(true);
    breaker.recordDelivery({ ok: true, status: 200, probeGrant: probe2.probeGrant });
    expect(breaker.snapshot().state).toBe("closed");
  });

  test("hard-opens on hard bounce > 2%, spam complaint >= 0.30%, STOP > 300 bps, and Blooio safety", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));

    const bounceBreaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "email:bounce",
      thresholds: { minBounceSamples: 10, hardBounceRateThreshold: 0.02 },
    });
    for (let i = 0; i < 9; i += 1) bounceBreaker.recordDelivery({ ok: true, status: 200 });
    bounceBreaker.recordDelivery({ ok: true, status: 200, hardBounce: true });
    expect(bounceBreaker.snapshot().state).toBe("open");
    expect(bounceBreaker.snapshot().tripSignal).toBe("hard_bounce");
    expect(bounceBreaker.snapshot().requiresManualReset).toBe(true);

    const complaintBreaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "email:complaint",
      thresholds: { minComplaintSamples: 1000, spamComplaintWarnRate: 0.001, spamComplaintOpenRate: 0.003 },
    });
    for (let i = 0; i < 998; i += 1) complaintBreaker.recordDelivery({ ok: true, status: 200 });
    complaintBreaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    complaintBreaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    expect(complaintBreaker.snapshot().state).toBe("closed");
    expect(complaintBreaker.snapshot().throttled).toBe(true);
    complaintBreaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    complaintBreaker.recordDelivery({ ok: true, status: 200, spamComplaint: true });
    expect(complaintBreaker.snapshot().state).toBe("open");
    expect(complaintBreaker.snapshot().tripSignal).toBe("spam_complaint");

    const stopBreaker = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "sms:stop",
      thresholds: { minStopSamples: 10, stopRateBpsThreshold: 200 },
    });
    for (let i = 0; i < 9; i += 1) stopBreaker.recordDelivery({ ok: true, status: 200 });
    stopBreaker.recordDelivery({ ok: true, status: 200, stopped: true });
    expect(stopBreaker.snapshot().state).toBe("open");
    expect(stopBreaker.snapshot().tripSignal).toBe("stop_rate");

    const safetyBreaker = new MultiSignalCircuitBreaker({ clock, scopeKey: "blooio:line-1" });
    safetyBreaker.recordSafetySignal({ kind: "blooio_safety", active: true, reason: "reply_only" });
    expect(safetyBreaker.canDispatch().allowed).toBe(false);
    const serialized = safetyBreaker.snapshot();
    const rehydrated = new MultiSignalCircuitBreaker({ clock, scopeKey: "blooio:line-1", initial: serialized });
    expect(rehydrated.canDispatch().allowed).toBe(false);
    rehydrated.reset();
    expect(rehydrated.canDispatch().allowed).toBe(true);
  });
});

describe("Deterministic Jitter & Pacing", () => {
  test("produces deterministic retry jitter, quiet-hours spread, and Poisson spacing", () => {
    const j1 = fullJitterDelayMs("msg-1", 3, 30_000, 30 * MINUTE);
    const j2 = fullJitterDelayMs("msg-1", 3, 30_000, 30 * MINUTE);
    expect(j1).toBe(j2);
    expect(j1).toBeGreaterThanOrEqual(0);
    expect(j1).toBeLessThanOrEqual(120_000);

    const d1 = decorrelatedJitterDelayMs("msg-1", 30_000, 10_000, 120_000);
    const d2 = decorrelatedJitterDelayMs("msg-1", 30_000, 10_000, 120_000);
    expect(d1).toBe(d2);
    expect(d1).toBeGreaterThanOrEqual(10_000);
    expect(d1).toBeLessThanOrEqual(90_000);

    const baseWake = Date.UTC(2026, 10, 27, 14, 0, 0);
    const offsetA = quietHoursSpreadOffsetMs("row-a", DEFAULT_QUIET_SPREAD_WINDOW_MS);
    const offsetB = quietHoursSpreadOffsetMs("row-b", DEFAULT_QUIET_SPREAD_WINDOW_MS);
    expect(offsetA).toBe(quietHoursSpreadOffsetMs("row-a", DEFAULT_QUIET_SPREAD_WINDOW_MS));
    expect(offsetA).toBeGreaterThanOrEqual(0);
    expect(offsetA).toBeLessThanOrEqual(DEFAULT_QUIET_SPREAD_WINDOW_MS);
    expect(offsetA).not.toBe(offsetB);
    expect(applyQuietHoursSpread(baseWake, "row-a", 0)).toBe(baseWake);

    const rng1 = new Rng(42);
    const rng2 = new Rng(42);
    const p1 = poissonSpacingMs(rng1, 10_000);
    const p2 = poissonSpacingMs(rng2, 10_000);
    expect(p1).toBe(p2);
    expect(p1).toBeGreaterThanOrEqual(4_000);
    expect(p1).toBeLessThanOrEqual(25_000);
  });
});

describe("ComplianceGate, CopyLinter, SimHash & SuppressionSync", () => {
  test("blocks RED modes, minors, unapproved AMBER, and EU/UK cold email", () => {
    expect(
      evaluateComplianceGate({ mode: "device_farm_social_automation", env: "production" }).allowed,
    ).toBe(false);
    expect(
      evaluateComplianceGate({ mode: "unauthenticated_scraping", env: "staging" }).allowed,
    ).toBe(false);
    expect(
      evaluateComplianceGate({ mode: "cold_sms_without_pewc", env: "dev" }).allowed,
    ).toBe(false);
    expect(
      evaluateComplianceGate({ mode: "consumer_cli_subscription", env: "production" }).allowed,
    ).toBe(false);
    expect(
      evaluateComplianceGate({ mode: "official_api_opt_in", env: "production", recipientIsMinor: true }).code,
    ).toBe("minor_outreach_prohibited");

    expect(
      evaluateComplianceGate({ mode: "us_b2b_commercial_email", env: "production", hasHitlApproval: false }).allowed,
    ).toBe(false);
    expect(
      evaluateComplianceGate({
        mode: "us_b2b_commercial_email",
        env: "production",
        hasHitlApproval: true,
        recipientCountry: "GB",
        hasRecordedConsent: false,
      }).code,
    ).toBe("opt_in_required_for_jurisdiction");
    expect(
      evaluateComplianceGate({
        mode: "us_b2b_commercial_email",
        env: "production",
        hasHitlApproval: true,
        recipientCountry: "US",
      }).allowed,
    ).toBe(true);
    expect(
      evaluateComplianceGate({
        mode: "inbound_qr_deeplink",
        env: "production",
      }).allowed,
    ).toBe(true);
  });

  test.each([{ mode: "cold_email_blast" }, { mode: "constructor" }, { mode: "toString" }, { mode: "__proto__" }, { mode: ["public_open_data"] }])(
    "blocks the unrecognised outreach mode %j",
    ({ mode }) => {
      expect(complianceTierOf(mode as never)).toBe("RED");
      const decision = evaluateComplianceGate({ mode: mode as never, env: "production" });
      expect(decision).toMatchObject({ allowed: false, tier: "RED", code: "unknown_mode_blocked" });
    },
  );

  test("rejects a spaced template token in an otherwise valid subject or body", () => {
    const email = { channel: "email", subject: "Hi Sam", text: "See you tomorrow.", isCommercial: false } as const;
    expect(lintComplianceCopy(email).ok).toBe(true);
    for (const input of [{ ...email, subject: "Hi {{ FIRST_NAME }}" }, { ...email, text: "See you {{\tmeet.time }}." }]) {
      expect(lintComplianceCopy(input)).toEqual({ ok: false, violations: ["unrendered_template_variable"] });
    }
  });

  test("lints CAN-SPAM, RFC 8058, AI disclosure, FTC #Ad, and unrendered tokens", () => {
    const badEmail = lintComplianceCopy({
      channel: "email",
      subject: "Hi {{FIRST_NAME}}",
      text: "Guaranteed date tonight! I am not an AI.",
      isCommercial: true,
      isAiGenerated: true,
    });
    expect(badEmail.ok).toBe(false);
    expect(badEmail.violations).toContain("unrendered_template_variable");
    expect(badEmail.violations).toContain("prohibited_claim");
    expect(badEmail.violations).toContain("missing_postal_address");
    expect(badEmail.violations).toContain("missing_unsubscribe_copy");
    expect(badEmail.violations).toContain("missing_rfc8058_headers");
    expect(badEmail.violations).toContain("missing_ai_disclosure");

    const goodEmail = lintComplianceCopy({
      channel: "email",
      subject: "NYC venue partnership with The Network",
      text: "Hello! Sent by The Network's AI Partnerships Coordinator. Reply or unsubscribe anytime. Eliza Research Corp, 228 Park Ave S, New York, NY 10003.",
      isCommercial: true,
      isAiGenerated: true,
      headers: {
        "List-Unsubscribe": "<https://ntwrk.party/api/unsubscribe?t=abc>, <mailto:unsub@ntwrk.party>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    });
    expect(goodEmail.ok).toBe(true);
    expect(goodEmail.violations).toEqual([]);

    const goodGmailLocal = lintComplianceCopy({
      channel: "email",
      transport: "gmail_local",
      subject: "Quick intro in SoHo",
      text: [
        "Hi Elena, read your distributed systems paper and wanted to connect.",
        "---",
        "Sent by The Network's AI assistant on behalf of The Network.",
        "The Network Ops, 228 Park Ave S Suite 49120, New York, NY 10003",
        "Unsubscribe instantly: https://ops.ntwrk.party/api/unsubscribe?token=abc or reply STOP.",
      ].join("\n"),
      isCommercial: true,
      isAiGenerated: true,
    });
    expect(goodGmailLocal.ok).toBe(true);
    expect(goodGmailLocal.violations).toEqual([]);

    const badGmailLocal = lintComplianceCopy({
      channel: "email",
      transport: "gmail_local",
      subject: "Quick intro",
      text: "Hello from SoHo without a footer or sender note.",
      isCommercial: true,
      isAiGenerated: true,
    });
    expect(badGmailLocal.ok).toBe(false);
    expect(badGmailLocal.violations).toContain("missing_postal_address");
    expect(badGmailLocal.violations).toContain("missing_unsubscribe_copy");
    expect(badGmailLocal.violations).toContain("missing_ai_disclosure");
    expect(badGmailLocal.violations).not.toContain("missing_rfc8058_headers");

    const badCreator = lintComplianceCopy({
      channel: "creator",
      text: "Check out this cool dating event in Soho",
      isCommercial: true,
      hasNativePaidToggle: false,
    });
    expect(badCreator.ok).toBe(false);
    expect(badCreator.violations).toContain("missing_ftc_disclosure");
    expect(badCreator.violations).toContain("missing_native_paid_toggle");
  });

  test("detects near-duplicate templates via 64-bit SimHash and catches unrendered vars", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const h1 = simHash64("Hey Alex, we are hosting a curated six person neighborhood dinner in SoHo this Thursday evening with warm introductions for local builders and creatives in New York.");
    const h2 = simHash64("Hey Jordan, we are hosting a curated six person neighborhood dinner in SoHo this Thursday evening with warm introductions for local builders and creatives in New York.");
    const h3 = simHash64("Completely different technical recruiting brief for Rust distributed systems engineers working on storage engines in Austin Texas.");
    expect(hammingDistance64(h1, h2)).toBeLessThanOrEqual(8);
    expect(hammingDistance64(h1, h3)).toBeGreaterThan(15);

    const guard = new TemplateEntropyGuard({ clock, maxHammingDistance: 3, maxNearDuplicates: 2 });
    const base = "We are hosting a curated neighborhood social salon near Washington Square Park this Friday night.";
    expect(guard.checkAndRecord("camp-1", base).ok).toBe(true);
    expect(guard.checkAndRecord("camp-1", base).ok).toBe(true);
    const blocked = guard.checkAndRecord("camp-1", base);
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("near_duplicate_entropy_limit");

    const unrendered = guard.checkAndRecord("camp-1", "Hello {{NAME}} from NYC");
    expect(unrendered.ok).toBe(false);
    expect(unrendered.reason).toBe("unrendered_template_variable");
  });

  test("supports versioned HMAC key rotation, bidirectional delta sync, and fail-closed checks", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const keyV1 = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };
    const keyV2 = { version: "v2", secret: "second-secret-key-at-least-32-bytes-long" };

    const marketingSync = new SuppressionSync({ clock, keys: [keyV1] });
    const rec = marketingSync.suppress({
      kind: "phone",
      value: "(212) 555-0199",
      scope: "global",
      reason: "stop_keyword",
      source: "marketing_email",
    });
    expect(rec?.hash.startsWith("v1:")).toBe(true);
    expect(rec?.hash).toBe(versionedContactHmac("phone", "+12125550199", keyV1));

    const platformSync = new SuppressionSync({ clock, keys: [keyV2, keyV1] });
    expect(platformSync.check({ kind: "phone", value: "+12125550199", scope: "sms" }).suppressed).toBe(false);
    platformSync.mergeDelta(marketingSync.exportDelta(0));

    const hit = platformSync.check({ kind: "phone", value: "+12125550199", scope: "sms" });
    expect(hit.suppressed).toBe(true);
    expect(hit.failClosed).toBe(false);
    expect(hit.record?.scope).toBe("global");

    const noKeySync = new SuppressionSync({ clock, keys: [] });
    const closed = noKeySync.check({ kind: "email", value: "a@example.com" });
    expect(closed.suppressed).toBe(true);
    expect(closed.failClosed).toBe(true);
  });

  test("treats an email domain root dot as the same suppressed contact", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const key = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };
    const sync = new SuppressionSync({ clock, keys: [key] });
    sync.suppress({
      kind: "email",
      value: "person@example.com",
      scope: "global",
      reason: "unsubscribe_link",
      source: "email_gateway",
    });

    expect(normalizeContactValue("email", " Person@Example.COM. ")).toBe("person@example.com");
    expect(versionedContactHmac("email", "person@example.com.", key)).toBe(
      versionedContactHmac("email", "person@example.com", key),
    );
    expect(sync.check({ kind: "email", value: "person@example.com.", scope: "email" }).suppressed).toBe(true);
  });

  test("preserves distinct non-global opt-out scopes for the same contact across suppress and mergeDelta", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const keyV1 = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };
    const syncA = new SuppressionSync({ clock, keys: [keyV1] });

    syncA.suppress({
      kind: "phone",
      value: "+12125550199",
      scope: "sms",
      reason: "stop_keyword",
      source: "sms_gateway",
    });
    clock.advance(MINUTE);
    syncA.suppress({
      kind: "phone",
      value: "+12125550199",
      scope: "email",
      reason: "unsubscribe_link",
      source: "email_gateway",
    });

    const smsHit = syncA.check({ kind: "phone", value: "+12125550199", scope: "sms" });
    expect(smsHit.suppressed).toBe(true);
    expect(smsHit.record?.scope).toBe("sms");

    const emailHit = syncA.check({ kind: "phone", value: "+12125550199", scope: "email" });
    expect(emailHit.suppressed).toBe(true);
    expect(emailHit.record?.scope).toBe("email");

    expect(syncA.check({ kind: "phone", value: "+12125550199", scope: "social" }).suppressed).toBe(false);

    const syncB = new SuppressionSync({ clock, keys: [keyV1] });
    expect(syncB.mergeDelta(syncA.exportDelta(0))).toBe(2);
    expect(syncB.check({ kind: "phone", value: "+12125550199", scope: "sms" }).suppressed).toBe(true);
    expect(syncB.check({ kind: "phone", value: "+12125550199", scope: "email" }).suppressed).toBe(true);
  });

  test("mergeDelta is idempotent and does not overwrite a newer minor suppression with an older non-minor delta", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const keyV1 = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };
    const olderSync = new SuppressionSync({ clock, keys: [keyV1] });
    olderSync.suppress({
      kind: "phone",
      value: "+12125550188",
      scope: "global",
      reason: "older_stop",
      source: "sms_gateway",
      isMinor: false,
    });
    const olderDelta = olderSync.exportDelta(0);

    clock.advance(10 * MINUTE);
    const newerSync = new SuppressionSync({ clock, keys: [keyV1] });
    newerSync.suppress({
      kind: "phone",
      value: "+12125550188",
      scope: "global",
      reason: "underage_block",
      source: "age_authority",
      isMinor: true,
    });

    // Replaying the older non-minor delta must be a no-op and keep newer reason/source + isMinor=true.
    expect(newerSync.mergeDelta(olderDelta)).toBe(0);
    expect(newerSync.mergeDelta(olderDelta)).toBe(0);
    const kept = newerSync.check({ kind: "phone", value: "+12125550188", scope: "sms" });
    expect(kept.suppressed).toBe(true);
    expect(kept.record?.isMinor).toBe(true);
    expect(kept.record?.reason).toBe("underage_block");
    expect(kept.record?.source).toBe("age_authority");
  });

  test("treats 00-prefix and trunk-(0) phone spellings as the same suppressed contact", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const key = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };
    const sync = new SuppressionSync({ clock, keys: [key] });
    sync.suppress({
      kind: "phone",
      value: "+442079460958",
      scope: "global",
      reason: "stop_keyword",
      source: "sms_gateway",
    });

    expect(normalizeContactValue("phone", "0044 20 7946 0958")).toBe("+442079460958");
    expect(normalizeContactValue("phone", "+44 (0)20 7946 0958")).toBe("+442079460958");
    expect(normalizeContactValue("phone", "001 (212) 555-0199")).toBe("+12125550199");
    // Punctuation/multiple separators around 00, the country code, or trunk (0),
    // and fullwidth spellings, are the same contact (matching blooio toE164).
    expect(normalizeContactValue("phone", "00-44 (0)20 7946 0958")).toBe("+442079460958");
    expect(normalizeContactValue("phone", "+44-(0)20 7946 0958")).toBe("+442079460958");
    expect(normalizeContactValue("phone", "00 (44) 20 7946 0958")).toBe("+442079460958");
    expect(normalizeContactValue("phone", "00 (1) 212-555-0199")).toBe("+12125550199");
    expect(normalizeContactValue("phone", "\uFF0B44 (0)20 7946 0958")).toBe("+442079460958");
    const hit = sync.check({ kind: "phone", value: "0044 (0)20 7946 0958", scope: "sms" });
    expect(hit.suppressed).toBe(true);
    expect(hit.failClosed).toBe(false);
    expect(hit.record?.scope).toBe("global");
  });
});
