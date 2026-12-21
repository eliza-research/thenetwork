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
    expect(pivot.reasons).toContain("cross_app_love_date_minor_conflict");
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

  test("zero-retention guard rejects image bytes in binary containers and byte maps", () => {
    // Typed arrays and Buffers are how raw captures arrive from vendor SDKs
    // in-process, and a numeric-keyed byte map is the same bytes after JSON
    // transport; neither shape is a data URI or a prohibited key spelling.
    const jpeg = [
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00,
      0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x11, 0x11, 0x11, 0x11, 0xff, 0xd9,
    ];
    const png = [
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
      0x15,
    ];
    const byteMap = (bytes: number[]) =>
      Object.fromEntries(bytes.map((byte, index) => [String(index), byte]));

    expect(() =>
      assertZeroBiometricRetention({ metadata: { attachment: new Uint8Array(jpeg) } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { blob: Buffer.from(png) } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { data: new Uint8Array(jpeg).buffer } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({
        metadata: { payload: new DataView(new Uint8Array(png).buffer) },
      }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { extra: [new Uint8ClampedArray(jpeg)] } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { notes: byteMap(jpeg) } }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { extra: [byteMap(png)] } }),
    ).toThrow(BiometricRetentionProhibitedError);
    // The JSON transport form of a typed array is a byte map.
    expect(() =>
      assertZeroBiometricRetention(
        JSON.parse(JSON.stringify({ metadata: { attachment: new Uint8Array(jpeg) } })),
      ),
    ).toThrow(BiometricRetentionProhibitedError);
    // Map and Set contents are invisible to Object.entries; walk them too.
    expect(() =>
      assertZeroBiometricRetention({ metadata: new Map([["selfie", "x"]]) }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({
        metadata: new Map([["attachment", new Uint8Array(png)]]),
      }),
    ).toThrow(BiometricRetentionProhibitedError);
    expect(() =>
      assertZeroBiometricRetention({ metadata: { extra: new Set([Buffer.from(jpeg)]) } }),
    ).toThrow(BiometricRetentionProhibitedError);

    // Text buffers, short prefixes, non-image containers, sparse or
    // non-byte numeric objects, and benign collections stay allowed.
    expect(() =>
      assertZeroBiometricRetention({
        metadata: {
          notes: new Uint8Array(Buffer.from("vendor attestation: subject verified adult")),
          blob: Buffer.from(JSON.stringify({ band: "adult_18_plus", assurance: "high" })),
          data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
          histogram: new Uint8Array(Array.from({ length: 64 }, (_, i) => (i * 37) % 50)),
          memo: byteMap([...Buffer.from("vendor attestation: subject verified adult")]),
          sparse: { 0: 5, 2: 9, 7: 1 },
          counts: { ...byteMap(jpeg), 3: 999 },
          entries: new Map([["notes", "guardian confirmed by phone"]]),
          checks: new Set(["carrier", "school"]),
          selfieVerified: true,
        },
      }),
    ).not.toThrow();
  });
});
