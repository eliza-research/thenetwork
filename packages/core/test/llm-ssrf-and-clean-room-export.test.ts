import { describe, expect, it } from "vitest";
import {
  DEFAULT_SURPLUS_BASE_URL,
  isBlockedLlmHost,
  parseSelfHostedAllowlist,
  resolveLlmBaseUrl,
} from "../src/llm.ts";
import {
  encryptTrajectoryPayload,
  exportCleanRoomTrajectoryBatch,
  MemoryTrajectoryKeyRing,
  sanitizeCleanRoomOutcomes,
  trajectoryExportAllowed,
  type StoredTrajectoryRecord,
} from "../src/trajectory/index.ts";

const TEST_MASTER_KEY = "clean-room-export-test-master-key-at-least-32-bytes!";

describe("Issue #1685: LLM SSRF allowlist hardening and clean-room TrajectorySpan export boundary", () => {
  it("blocks cloud metadata, IPv4-mapped IPv6 metadata, trailing-dot FQDN, and HTTP non-loopback SSRF targets", () => {
    const blockedHosts = [
      "169.254.169.254",
      "169.254.169.254.",
      "169.254.169.254:80",
      "0.0.0.0",
      "100.100.100.200",
      "metadata.google.internal",
      "metadata.google.internal.",
      "metadata.goog",
      "instance-data",
      "[::]",
      "[fe80::1]",
      "[::ffff:169.254.169.254]",
      "[::ffff:a9fe:a9fe]",
      "[::ffff:0.0.0.0]",
      "[::ffff:0:1]",
      "[::169.254.169.254]",
      "[::a9fe:a9fe]",
      "[fd00:ec2::254]",
      "[0:0:0:0:0:ffff:a9fe:a9fe]",
      "[64:ff9b::a9fe:a9fe]",
      "[64:ff9b::169.254.169.254]",
      "[64:ff9b::1]",
      "[64:ff9b:1::a9fe:a9fe]",
      "[64:ff9b:1:a9fe:a900:fe00::]",
      "2852039166",
      "0xa9fea9fe",
      "0251.0376.0251.0376",
    ];

    for (const host of blockedHosts) {
      expect(isBlockedLlmHost(host)).toBe(true);
    }

    // Benign public IPv4 embedded in NAT64 prefixes should remain allowed
    expect(isBlockedLlmHost("[64:ff9b::8.8.8.8]")).toBe(false);
    expect(isBlockedLlmHost("[64:ff9b:1:808:800:800::]")).toBe(false);

    const poisonedAllowlist = [
      ...blockedHosts,
      "vllm.internal.example.com",
      "sglang.vpc.example.com:8443",
    ].join(",");

    const parsed = parseSelfHostedAllowlist(poisonedAllowlist);
    expect(parsed.has("vllm.internal.example.com")).toBe(true);
    expect(parsed.has("sglang.vpc.example.com:8443")).toBe(true);
    expect(parsed.size).toBe(2);

    const env = {
      NODE_ENV: "production",
      LLM_SELF_HOSTED_ALLOWLIST: poisonedAllowlist,
    };

    // Allowlisted HTTPS endpoints route cleanly
    expect(
      resolveLlmBaseUrl("https://vllm.internal.example.com/v1", DEFAULT_SURPLUS_BASE_URL, env),
    ).toBe("https://vllm.internal.example.com/v1");
    expect(
      resolveLlmBaseUrl("https://sglang.vpc.example.com:8443/v1", DEFAULT_SURPLUS_BASE_URL, env),
    ).toBe("https://sglang.vpc.example.com:8443/v1");

    // HTTP non-loopback rejected even when host is allowlisted
    expect(
      resolveLlmBaseUrl("http://vllm.internal.example.com/v1", DEFAULT_SURPLUS_BASE_URL, env),
    ).toBe(DEFAULT_SURPLUS_BASE_URL);

    // SSRF metadata & IPv4-mapped IPv6 targets fall back to safe default URL
    for (const badUrl of [
      "https://169.254.169.254/latest/meta-data",
      "https://169.254.169.254./latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1",
      "https://[::ffff:169.254.169.254]/v1",
      "https://[::ffff:a9fe:a9fe]/v1",
      "https://[fd00:ec2::254]/v1",
      "https://[::169.254.169.254]/v1",
      "https://[::ffff:0:1]/v1",
      "https://[64:ff9b::a9fe:a9fe]/v1",
      "https://[64:ff9b:1::a9fe:a9fe]/v1",
      "https://2852039166/v1",
      "https://0xa9fea9fe/v1",
      "https://100.100.100.200/latest",
      "https://evil.unallowlisted.example.com/v1",
    ]) {
      expect(resolveLlmBaseUrl(badUrl, DEFAULT_SURPLUS_BASE_URL, env)).toBe(DEFAULT_SURPLUS_BASE_URL);
    }

    // Loopback blocked in production even if listed in LLM_SELF_HOSTED_ALLOWLIST
    expect(
      resolveLlmBaseUrl("https://127.0.0.1/v1", DEFAULT_SURPLUS_BASE_URL, {
        NODE_ENV: "production",
        LLM_SELF_HOSTED_ALLOWLIST: "127.0.0.1",
      }),
    ).toBe(DEFAULT_SURPLUS_BASE_URL);

    // Loopback Digital Twin allowed in test env
    expect(
      resolveLlmBaseUrl("http://127.0.0.1:4999/llm/surplus/v1", DEFAULT_SURPLUS_BASE_URL, {
        NODE_ENV: "test",
      }),
    ).toBe("http://127.0.0.1:4999/llm/surplus/v1");
  });

  it("trajectoryExportAllowed blocks minors, closed-lab CoT, private DMs/raw chat, missing consent, and shredded/redacted spans", () => {
    expect(
      trajectoryExportAllowed({
        isMinor: false,
        memberAge: 28,
        adultOptIn: true,
        piiScrubbed: true,
        source: "first_party_adult_outcome",
        domain: "approved_adult_coordination_outcome",
        payloadState: "decrypted",
      }),
    ).toBe(true);

    // Minor flag or underage or NaN age -> blocked
    expect(
      trajectoryExportAllowed({
        isMinor: true,
        memberAge: 28,
        adultOptIn: true,
        piiScrubbed: true,
        source: "first_party_adult_outcome",
        domain: "approved_adult_coordination_outcome",
      }),
    ).toBe(false);
    expect(
      trajectoryExportAllowed({
        isMinor: false,
        memberAge: 17,
        adultOptIn: true,
        piiScrubbed: true,
        source: "first_party_adult_outcome",
        domain: "approved_adult_coordination_outcome",
      }),
    ).toBe(false);
    expect(
      trajectoryExportAllowed({
        isMinor: false,
        memberAge: Number.NaN,
        adultOptIn: true,
        piiScrubbed: true,
        source: "first_party_adult_outcome",
        domain: "approved_adult_coordination_outcome",
      }),
    ).toBe(false);

    // Closed-lab CoT -> blocked
    expect(
      trajectoryExportAllowed({
        isMinor: false,
        adultOptIn: true,
        piiScrubbed: true,
        source: "closed_lab_cot",
        domain: "approved_adult_coordination_outcome",
      }),
    ).toBe(false);

    // Private DM / love_date_raw_chat -> blocked
    expect(
      trajectoryExportAllowed({
        isMinor: false,
        adultOptIn: true,
        piiScrubbed: true,
        source: "first_party_adult_outcome",
        domain: "love_date_raw_chat",
      }),
    ).toBe(false);
    expect(
      trajectoryExportAllowed({
        isMinor: false,
        adultOptIn: true,
        piiScrubbed: true,
        source: "first_party_adult_outcome",
        domain: "friendship_private_dm",
      }),
    ).toBe(false);

    // Shredded / redacted -> blocked
    expect(
      trajectoryExportAllowed({
        isMinor: false,
        adultOptIn: true,
        piiScrubbed: true,
        source: "first_party_adult_outcome",
        domain: "approved_adult_coordination_outcome",
        payloadState: "shredded",
      }),
    ).toBe(false);
  });

  it("strips top-level and nested closed-lab CoT and raw chat keys while keeping scrubbed ground-truth outcomes", () => {
    const res = sanitizeCleanRoomOutcomes({
      attendedVerified: true,
      secondEncounter60d: true,
      staffReviewOverride: false,
      runLog: {
        propensity: 0.72,
        reasoning: "nested hidden CoT",
        nested: [{ thought: "deep hidden CoT", score: 1 }],
      },
      propensities: [{ chain_of_thought: "array hidden CoT", weight: 0.5 }],
      reasoning: "secret chain of thought from closed frontier model",
      reasoning_content: "more hidden CoT",
      chain_of_thought: "internal scratchpad",
      rawChat: "hey call me at 555-0199",
      unknownExtraField: "dropped",
    });

    expect(res.leakDetected).toBe(false);
    expect(res.strippedCotKeys).toEqual([
      "reasoning",
      "thought",
      "chain_of_thought",
      "reasoning",
      "reasoning_content",
      "chain_of_thought",
      "rawChat",
    ]);
    expect(res.outcomes).toEqual({
      attendedVerified: true,
      secondEncounter60d: true,
      staffReviewOverride: false,
      runLog: { propensity: 0.72, nested: [{ score: 1 }] },
      propensities: [{ weight: 0.5 }],
    });
  });

  it("exports 0 minors, 0 closed-lab CoT, emits CA AB 2013 manifest, and renders crypto-shredded spans unreadable", async () => {
    const keyRing = new MemoryTrajectoryKeyRing(TEST_MASTER_KEY);
    const adultDek = await keyRing.getOrCreateDek({
      personId: "adult-opt-in-1",
      isMinor: false,
      dayKey: "2026-12-08",
    });
    expect(adultDek).not.toBe("redacted");
    if (adultDek === "redacted") throw new Error("Expected adult DEK");

    const minorDek = await keyRing.getOrCreateDek({
      personId: "minor-1",
      isMinor: true,
      dayKey: "2026-12-08",
    });
    expect(minorDek).toBe("redacted");

    const baseSpanMeta = {
      schemaVersion: 1 as const,
      traceId: "trace-1",
      app: "ntwrk" as const,
      kind: "match_run" as const,
      name: "match.outcome",
      startedAt: Date.parse("2026-12-08T10:00:00.000Z"),
      durationMs: 120,
      status: "ok" as const,
    };

    const adultRecord: StoredTrajectoryRecord = {
      ...baseSpanMeta,
      spanId: "span-adult-ok",
      dekRef: adultDek.dekRef,
      payloadEnc: encryptTrajectoryPayload(
        {
          attendedVerified: true,
          secondEncounter60d: true,
          staffReviewOverride: false,
          propensity: 0.85,
          reasoning: "must-be-stripped-cot",
        },
        adultDek.key,
        adultDek.dekRef,
      ),
    };

    const minorRecord: StoredTrajectoryRecord = {
      ...baseSpanMeta,
      spanId: "span-minor-redacted",
      dekRef: "redacted",
    };

    const cotSourceRecord: StoredTrajectoryRecord = {
      ...baseSpanMeta,
      spanId: "span-closed-cot",
      payloadPlain: { attendedVerified: true },
    };

    const loveRawChatRecord: StoredTrajectoryRecord = {
      ...baseSpanMeta,
      app: "love",
      spanId: "span-love-raw",
      payloadPlain: { attendedVerified: true },
    };

    const consentByPerson = {
      "adult-opt-in-1": { adultOptIn: true, isMinor: false, memberAge: 31 },
      "minor-1": { adultOptIn: true, isMinor: true, memberAge: 16 },
    };

    const beforeShred = await exportCleanRoomTrajectoryBatch({
      records: [
        { record: adultRecord, personId: "adult-opt-in-1" },
        { record: minorRecord, personId: "minor-1" },
        { record: cotSourceRecord, personId: "adult-opt-in-1", source: "closed_lab_cot" },
        { record: loveRawChatRecord, personId: "adult-opt-in-1", domain: "love_date_raw_chat" },
      ],
      keyRing,
      consentByPerson,
      datasetId: "thenetwork-clean-room-v1",
      datasetVersion: "2026.12.08",
      exportedAtIso: "2026-12-08T12:00:00.000Z",
    });

    expect(beforeShred.exported).toHaveLength(1);
    expect(beforeShred.exported[0]?.spanId).toBe("span-adult-ok");
    expect(beforeShred.exported[0]?.strippedCotKeysCount).toBe(1);
    expect(beforeShred.exported[0]?.outcomes).toEqual({
      attendedVerified: true,
      secondEncounter60d: true,
      staffReviewOverride: false,
      propensity: 0.85,
    });
    expect("personId" in (beforeShred.exported[0] ?? {})).toBe(false);
    expect("dekRef" in (beforeShred.exported[0] ?? {})).toBe(false);
    expect(beforeShred.manifest).toMatchObject({
      law: "CA_AB_2013",
      datasetId: "thenetwork-clean-room-v1",
      containsPersonalInformation: false,
      containsMinorData: false,
      containsClosedLabCot: false,
      piiScrubbed: true,
      cryptoShreddingEnforced: true,
      exportedRecordCount: 1,
      skipped: {
        minorOrRedacted: 1,
        shredded: 0,
        noConsentOrRevoked: 0,
        closedLabCot: 1,
        blockedDomain: 1,
        piiLeakDetected: 0,
      },
    });
    expect(beforeShred.manifest.manifestSha256).toMatch(/^[a-f0-9]{64}$/);

    // Crypto-shred the adult's key -> historical encrypted span becomes unreadable and unexportable
    await keyRing.shredPerson("adult-opt-in-1");

    const afterShred = await exportCleanRoomTrajectoryBatch({
      records: [{ record: adultRecord, personId: "adult-opt-in-1" }],
      keyRing,
      consentByPerson,
      datasetId: "thenetwork-clean-room-v1",
      datasetVersion: "2026.12.08-post-shred",
      exportedAtIso: "2026-12-08T12:05:00.000Z",
    });

    expect(afterShred.exported).toHaveLength(0);
    expect(afterShred.manifest.exportedRecordCount).toBe(0);
    expect(afterShred.manifest.skipped.shredded).toBe(1);

    // Fail-closed negative cases: payloadEnc without dekRef, prototype personId, love/friendship app without domain, minor/pii flags
    const failClosedBatch = await exportCleanRoomTrajectoryBatch({
      records: [
        {
          record: { ...baseSpanMeta, spanId: "enc-no-dek", payloadEnc: "fake-cipher" },
          personId: "adult-opt-in-1",
        },
        {
          record: { ...baseSpanMeta, spanId: "proto-person", payloadPlain: { attendedVerified: true } },
          personId: "toString",
        },
        {
          record: { ...baseSpanMeta, app: "love", spanId: "love-implicit", payloadPlain: { attendedVerified: true } },
          personId: "adult-opt-in-1",
        },
        {
          record: { ...baseSpanMeta, app: "friendship", spanId: "friendship-implicit", payloadPlain: { attendedVerified: true } },
          personId: "adult-opt-in-1",
        },
        {
          record: { ...baseSpanMeta, spanId: "minor-flagged", flags: ["minor"], payloadPlain: { attendedVerified: true } },
          personId: "adult-opt-in-1",
        },
        {
          record: { ...baseSpanMeta, spanId: "pii-flagged", flags: ["pii_leak"], payloadPlain: { attendedVerified: true } },
          personId: "adult-opt-in-1",
        },
      ],
      keyRing,
      consentByPerson,
      datasetId: "thenetwork-clean-room-v1",
      datasetVersion: "2026.12.08-fail-closed",
      exportedAtIso: "2026-12-08T12:10:00.000Z",
    });

    expect(failClosedBatch.exported).toHaveLength(0);
    expect(failClosedBatch.manifest.skipped).toEqual({
      minorOrRedacted: 1,
      shredded: 1,
      noConsentOrRevoked: 1,
      closedLabCot: 0,
      blockedDomain: 2,
      piiLeakDetected: 1,
    });
  });
});
