// spec/memberAge.md, "Story: Protect minors on the platform"
// spec/friendIntroAge.md, "Story: Introduce a minor for friendship only to people close in age"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "../../core/src/clock.ts";
import {
  AGE_ASSURANCE_TWIN_SECRET,
  startMockServices,
  type MockServicesServer,
} from "@vibestack/thenetwork";
import {
  AgeVelocityMonitor,
  assertZeroBiometricRetention,
  BiometricRetentionProhibitedError,
  evaluateTeenLanePublicEnabled,
  HttpAgeAssuranceAdapter,
  MemoryAgeAssuranceAdapter,
  ageBandFromBirthDate,
} from "../src/age-assurance.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("Privacy-Preserving Age-Assurance Adapter & Loopback Twin (Issue #1684)", () => {
  let mockServer: MockServicesServer;
  let serverClock: SimClock;

  beforeAll(async () => {
    serverClock = new SimClock(START_MS);
    mockServer = await startMockServices({
      port: 0,
      seed: 1684,
      clock: serverClock,
    });
  }, 60_000);

  afterAll(async () => {
    await mockServer?.stop();
  });

  test("a birth date that does not exist derives no age band", () => {
    const asOf = Date.UTC(2026, 2, 1);
    expect(ageBandFromBirthDate("2008-02-31", asOf)).toBeNull();
    expect(ageBandFromBirthDate("2008-04-31", asOf)).toBeNull();
    expect(ageBandFromBirthDate("2009-02-29", asOf)).toBeNull();
    expect(ageBandFromBirthDate("2008-02-29", asOf)).toBe("adult_18_plus");
    expect(ageBandFromBirthDate("2008-03-01", asOf)).toBe("adult_18_plus");
  });

  test("rejects raw government ID scans and biometric templates locally and on the loopback twin", async () => {
    expect(() =>
      assertZeroBiometricRetention({
        subjectId: "u1",
        idImage: "data:image/jpeg;base64,/9j/4AAQ",
      }),
    ).toThrow(BiometricRetentionProhibitedError);

    expect(() =>
      assertZeroBiometricRetention({
        subjectId: "u1",
        nested: { faceEmbedding: [0.1, 0.2, 0.3] },
      }),
    ).toThrow(BiometricRetentionProhibitedError);

    // Loopback HTTP twin must refuse biometric/ID payloads with 400 BIOMETRIC_OR_RAW_ID_PROHIBITED.
    const res = await fetch(`${mockServer.url}/mock/age-assurance/attest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subjectId: "person_bio_attack",
        method: "yoti_kid_zero_storage",
        claimedBirthDate: "1998-05-10",
        biometricTemplate: "raw-face-template-bytes",
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("BIOMETRIC_OR_RAW_ID_PROHIBITED");
  });

  test("HttpAgeAssuranceAdapter issues and verifies signed zero-retention tokens, blocks tampering, expiry, and replay", async () => {
    const adapter = new HttpAgeAssuranceAdapter({
      baseUrl: `${mockServer.url}/mock/age-assurance`,
      clock: serverClock,
      secret: AGE_ASSURANCE_TWIN_SECRET,
    });

    // Adult 18+ attestation
    const adultToken = await adapter.requestAttestation({
      subjectId: "adult_person_1",
      method: "yoti_kid_zero_storage",
      claimedBirthDate: "1996-04-12",
    });
    expect(adultToken.ageBand).toBe("adult_18_plus");
    expect(adultToken.signature).toHaveLength(64);
    const adultVerified = await adapter.verifyToken(adultToken);
    expect(adultVerified.ok).toBe(true);
    expect(adultVerified.canJoinPlatform).toBe(true);
    expect(adultVerified.isMinorBand).toBe(false);
    expect(adultVerified.canBeAdultMatched).toBe(true);

    // Replay of the same token nonce MUST fail with token_replayed.
    const replay = await adapter.verifyToken(adultToken);
    expect(replay.ok).toBe(false);
    expect(replay.reason).toBe("token_replayed");

    // Tampered ageBand (minor -> adult_18_plus) MUST fail signature check.
    const minorToken = await adapter.requestAttestation({
      subjectId: "minor_person_1",
      method: "on_device_facial_estimation",
      claimedBirthDate: "2010-08-15",
    });
    expect(minorToken.ageBand).toBe("minor_13_17");
    const tampered = await adapter.verifyToken({ ...minorToken, ageBand: "adult_18_plus" });
    expect(tampered.ok).toBe(false);
    expect(tampered.reason).toBe("invalid_signature");

    // Genuine minor token verifies as joinable minor (not adult-matched).
    const minorVerified = await adapter.verifyToken(minorToken);
    expect(minorVerified.ok).toBe(true);
    expect(minorVerified.canJoinPlatform).toBe(true);
    expect(minorVerified.isMinorBand).toBe(true);
    expect(minorVerified.canBeAdultMatched).toBe(false);

    // Under-13 token verifies as NOT joinable.
    const childToken = await adapter.requestAttestation({
      subjectId: "child_person_1",
      method: "carrier_telco_age",
      claimedBirthDate: "2015-03-01",
    });
    expect(childToken.ageBand).toBe("under_13");
    const childVerified = await adapter.verifyToken(childToken);
    expect(childVerified.ok).toBe(true);
    expect(childVerified.canJoinPlatform).toBe(false);
    expect(childVerified.isMinorBand).toBe(true);

    // Expired token rejected via Clock (zero Date.now()).
    const expiringToken = await adapter.requestAttestation({
      subjectId: "expiring_person",
      method: "school_domain_guardian",
      claimedBirthDate: "2009-09-01",
    });
    serverClock.advance(20 * MINUTE);
    const expired = await adapter.verifyToken(expiringToken);
    expect(expired.ok).toBe(false);
    expect(expired.reason).toBe("token_expired");
  });

  test("MemoryAgeAssuranceAdapter enforces signature, expiry, and nonce replay deterministically", async () => {
    const clock = new SimClock(START_MS);
    const mem = new MemoryAgeAssuranceAdapter({ clock, secret: "unit-test-secret-key-32-chars-ok" });
    const tok = await mem.requestAttestation({
      subjectId: "mem_1",
      method: "carrier_telco_age",
      claimedBirthDate: "1994-02-02",
    });
    expect((await mem.verifyToken(tok)).ok).toBe(true);
    expect((await mem.verifyToken(tok)).reason).toBe("token_replayed");
  });

  test("Phase 1A adult-only gate preserves Owner Decision D1 by default and gates Phase 1B when explicitly enabled", () => {
    // Owner Decision D1 default (enforcePhase1AGate omitted/false): teen intros ON unless teenStopActive.
    expect(
      evaluateTeenLanePublicEnabled({
        teenStopActive: false,
        ageAssuranceActive: false,
        abuseMolestationInsuranceBound: false,
        namedTsOfficerSignOff: false,
      }),
    ).toEqual({ teenLanePublicEnabled: true, reason: "d1_launch_default_active" });

    // One-staff teenStop ALWAYS disables teen intros immediately.
    expect(
      evaluateTeenLanePublicEnabled({
        teenStopActive: true,
        ageAssuranceActive: true,
        abuseMolestationInsuranceBound: true,
        namedTsOfficerSignOff: true,
      }),
    ).toEqual({ teenLanePublicEnabled: false, reason: "teen_stop_active" });

    // When founder explicitly activates Phase 1A adult-only gate, all 3 prerequisites are required.
    expect(
      evaluateTeenLanePublicEnabled({
        teenStopActive: false,
        enforcePhase1AGate: true,
        ageAssuranceActive: false,
        abuseMolestationInsuranceBound: true,
        namedTsOfficerSignOff: true,
      }),
    ).toEqual({ teenLanePublicEnabled: false, reason: "phase1a_missing_age_assurance" });

    expect(
      evaluateTeenLanePublicEnabled({
        teenStopActive: false,
        enforcePhase1AGate: true,
        ageAssuranceActive: true,
        abuseMolestationInsuranceBound: false,
        namedTsOfficerSignOff: true,
      }),
    ).toEqual({ teenLanePublicEnabled: false, reason: "phase1a_missing_abuse_insurance" });

    expect(
      evaluateTeenLanePublicEnabled({
        teenStopActive: false,
        enforcePhase1AGate: true,
        ageAssuranceActive: true,
        abuseMolestationInsuranceBound: true,
        namedTsOfficerSignOff: false,
      }),
    ).toEqual({ teenLanePublicEnabled: false, reason: "phase1a_missing_ts_officer_signoff" });

    expect(
      evaluateTeenLanePublicEnabled({
        teenStopActive: false,
        enforcePhase1AGate: true,
        ageAssuranceActive: true,
        abuseMolestationInsuranceBound: true,
        namedTsOfficerSignOff: true,
      }),
    ).toEqual({ teenLanePublicEnabled: true, reason: "phase1b_all_gates_satisfied" });
  });

  test("AgeVelocityMonitor flags cross-app slop.date conflict and multi-account DOB probing as ageConflict -> teenReady=false + HeldForStaff", () => {
    const clock = new SimClock(START_MS);
    const monitor = new AgeVelocityMonitor(clock);

    // 18yo enrolls on slop.date, then claims 16yo on friends.help
    const first = monitor.recordAndEvaluate({
      identityKey: "line:+12125550188",
      accountId: "acc_love_1",
      app: "love",
      birthDate: "2008-03-01",
    });
    expect(first.ageConflict).toBe(false);
    expect(first.teenReady).toBe(false);

    clock.advance(5 * MINUTE);
    const pivot = monitor.recordAndEvaluate({
      identityKey: "line:+12125550188",
      accountId: "acc_friendship_1",
      app: "friendship",
      birthDate: "2010-06-01",
    });
    expect(pivot.ageConflict).toBe(true);
    expect(pivot.teenReady).toBe(false);
    expect(pivot.escalateToHeldForStaff).toBe(true);
    expect(pivot.reasons).toContain("cross_app_love_minor_conflict");
    expect(pivot.reasons).toContain("multi_account_dob_probing_velocity");
  });

  test("zero-retention guard rejects prohibited fields nested past the old depth cap and data URLs inside arrays", () => {
    let deep: Record<string, unknown> = { selfie: "raw-bytes" };
    for (let i = 0; i < 12; i++) deep = { metadata: deep };
    expect(() => assertZeroBiometricRetention(deep)).toThrow(BiometricRetentionProhibitedError);

    expect(() =>
      assertZeroBiometricRetention({ photos: ["data:image/png;base64,iVBORw0KGgo="] }),
    ).toThrow(BiometricRetentionProhibitedError);

    let benign: Record<string, unknown> = { note: "ok" };
    for (let i = 0; i < 12; i++) benign = { metadata: benign };
    expect(() => assertZeroBiometricRetention(benign)).not.toThrow();

    const cyclic: Record<string, unknown> = { note: "ok" };
    cyclic.self = cyclic;
    expect(() => assertZeroBiometricRetention(cyclic)).not.toThrow();
  });

  test("zero-retention guard rejects PDF and ZIP document payloads under stem-free keys", () => {
    // Government ID scans are ordinarily PDFs or ZIP archives wrapping scans,
    // not raster images, so document signatures must be refused in every
    // bare encoding, not only behind a data: prefix.
    const pdfBytes = Buffer.concat([
      Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"),
      Buffer.alloc(900, 0x20),
      Buffer.from("\n%%EOF"),
    ]);
    const zipBytes = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]),
      Buffer.alloc(600, 0x41),
      Buffer.from([0x50, 0x4b, 0x05, 0x06]),
    ]);
    const mimeWrap = (s: string) => s.replace(/(.{76})/g, "$1\n");

    expect(() =>
      assertZeroBiometricRetention({ metadata: { attachment: pdfBytes.toString("base64") } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({
        metadata: { vendorPayload: { x: pdfBytes.toString("base64url") } },
      }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { blob: mimeWrap(zipBytes.toString("base64")) } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { notes: pdfBytes.toString("hex") } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { data: [...pdfBytes] } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { payload: [[...zipBytes]] } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({
        metadata: { notes: `[scan](data:application/pdf;base64,${pdfBytes.toString("base64")})` },
      }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { extra: pdfBytes.toString("latin1") } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({
        metadata: { attachment: Buffer.concat([Buffer.from("vendor-export\n"), pdfBytes]).toString("base64") },
      }),
    ).toThrow(BiometricRetentionProhibitedError);

    // Legitimate metadata stays allowed: base64 text and JSON attestations,
    // digests, prose mentioning a format, text and histogram byte arrays,
    // float score arrays, and non-document data URIs.
    expect(() =>
      assertZeroBiometricRetention({
        metadata: {
          notes: Buffer.from("vendor attestation: subject verified adult, no document attached").toString("base64"),
          blob: Buffer.from(
            JSON.stringify({ band: "adult_18_plus", assurance: "high", checks: ["carrier", "school"] }),
          ).toString("base64"),
          signature: "a1b2c3d4e5f6".repeat(5) + "abcd",
          remark: "vendor confirms a PDF attestation was reviewed offline, nothing attached",
          data: [...Buffer.from("vendor attestation: subject verified adult, checks passed")],
          histogram: Array.from({ length: 128 }, (_, i) => (i * 37) % 50),
          scores: Array.from({ length: 40 }, (_, i) => 0.5 + (i % 7) / 20),
          memo: `data:text/plain;base64,${Buffer.from("verified adult, no attachment").toString("base64")}`,
          selfieVerified: true,
        },
      }),
    ).not.toThrow();
  });
});
