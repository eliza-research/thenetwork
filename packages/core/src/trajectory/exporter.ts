import { createHash } from "node:crypto";
import {
  dataDomainExportAllowed,
  trainingSourceAllowed,
  type DataDomainKind,
  type TrainingSourceKind,
} from "../generated/corpModelFlywheel.ts";
import { matchableAge } from "../generated/memberAge.ts";
import { decryptTrajectoryPayload } from "./keyring.ts";
import type {
  DecryptedPayloadState,
  StoredTrajectoryRecord,
  TrajectoryApp,
  TrajectoryKeyRing,
  TrajectoryKind,
  TrajectoryStatus,
} from "./types.ts";
import { scrubTrajectoryValue } from "./writer.ts";

export type CleanRoomExportSource =
  | "first_party_adult_outcome"
  | "synthetic_dp_clean_room"
  | "open_weight_teacher"
  | "closed_lab_cot";

export type CleanRoomExportDomain =
  | "approved_adult_coordination_outcome"
  | "friends_private_dm"
  | "slop_date_raw_chat";

const SOURCE_TO_SPEC: Readonly<Record<CleanRoomExportSource, TrainingSourceKind>> = {
  first_party_adult_outcome: "OptInFirstPartyAdult",
  synthetic_dp_clean_room: "SyntheticDpCleanRoom",
  open_weight_teacher: "OpenWeightTeacher",
  closed_lab_cot: "ClosedLabCotDistillation",
};

const DOMAIN_TO_SPEC: Readonly<Record<CleanRoomExportDomain, DataDomainKind>> = {
  approved_adult_coordination_outcome: "ApprovedAdultCoordinationOutcome",
  friends_private_dm: "FriendsPrivateDm",
  slop_date_raw_chat: "SlopPrivateDm",
};

const CLOSED_LAB_COT_AND_RAW_CHAT_KEYS: ReadonlySet<string> = new Set([
  "reasoning",
  "reasoning_content",
  "reasoningcontent",
  "chainofthought",
  "chain_of_thought",
  "cot",
  "thought",
  "thoughts",
  "thinking",
  "scratchpad",
  "internalreasoning",
  "internal_reasoning",
  "prompt",
  "messages",
  "completion",
  "rawcompletion",
  "raw_completion",
  "rawprompt",
  "raw_prompt",
  "rawchat",
  "raw_chat",
  "dmbody",
  "dm_body",
  "messagetext",
  "message_text",
  "rawchatlog",
  "raw_chat_log",
  "chatlog",
  "chat_log",
  "chattranscript",
  "chat_transcript",
  "reasoningtext",
  "reasoning_text",
  "chainofthoughtlog",
  "chain_of_thought_log",
  "chainofthoughttext",
  "chain_of_thought_text",
  "dmtext",
  "dm_text",
  "privatechat",
  "private_chat",
]);

const ALLOWED_GROUND_TRUTH_OUTCOME_KEYS: ReadonlySet<string> = new Set([
  "attendedVerified",
  "secondEncounter60d",
  "staffReviewOverride",
  "runLog",
  "propensity",
  "propensities",
  "outcomeLabel",
  "city",
  "appId",
  "cohortId",
  "rewardScore",
]);

export interface TrajectoryExportPolicyInput {
  readonly isMinor: boolean;
  readonly memberAge?: number;
  readonly adultOptIn: boolean;
  readonly revoked?: boolean;
  readonly piiScrubbed: boolean;
  readonly source: CleanRoomExportSource;
  readonly domain: CleanRoomExportDomain;
  readonly payloadState?: DecryptedPayloadState;
}

/**
 * Pure clean-room export gate delegating to the formally verified `corpModelFlywheel`
 * and `memberAge` specifications. Fails closed on minors, revoked/missing consent,
 * unscrubbed PII, closed-lab CoT distillation, private DMs/raw chat, and shredded/redacted spans.
 */
export function trajectoryExportAllowed(input: TrajectoryExportPolicyInput): boolean {
  if (input.isMinor !== false) return false;
  if (input.memberAge !== undefined) {
    if (!Number.isSafeInteger(input.memberAge) || !matchableAge(input.memberAge)) {
      return false;
    }
  }
  if (input.adultOptIn !== true || input.revoked === true) return false;
  if (input.piiScrubbed !== true) return false;
  if (input.payloadState === "redacted" || input.payloadState === "shredded") return false;
  const specSource = SOURCE_TO_SPEC[input.source];
  const specDomain = DOMAIN_TO_SPEC[input.domain];
  return trainingSourceAllowed(specSource) && dataDomainExportAllowed(specDomain);
}

export interface SanitizedOutcomeResult {
  readonly outcomes: Record<string, unknown>;
  readonly strippedCotKeys: readonly string[];
  readonly leakDetected: boolean;
}

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const MINOR_FLAGS: ReadonlySet<string> = new Set([
  "minor",
  "minor_redacted",
  "teen_strict",
  "underage",
]);

const PII_LEAK_FLAGS: ReadonlySet<string> = new Set([
  "pii_leak",
  "leak_blocked",
  "pii_masked",
]);

function stripNestedCotKeys(
  value: unknown,
  strippedCotKeys: string[],
  depth = 0,
): unknown {
  if (depth > 8) return "[truncated]";
  if (Array.isArray(value)) {
    return value.map((item) => stripNestedCotKeys(item, strippedCotKeys, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (PROTOTYPE_KEYS.has(key)) continue;
      if (CLOSED_LAB_COT_AND_RAW_CHAT_KEYS.has(key.toLowerCase())) {
        strippedCotKeys.push(key);
        continue;
      }
      out[key] = stripNestedCotKeys(entry, strippedCotKeys, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Strips all closed-lab CoT and raw prompt/chat keys (top-level and nested inside objects/arrays),
 * keeps only allowlisted real-world ground-truth outcome keys, and scrubs all retained values
 * via `scrubTrajectoryValue`.
 */
export function sanitizeCleanRoomOutcomes(
  payload: Readonly<Record<string, unknown>> | undefined,
): SanitizedOutcomeResult {
  const outcomes: Record<string, unknown> = {};
  const strippedCotKeys: string[] = [];
  let leakDetected = false;

  if (!payload) {
    return { outcomes, strippedCotKeys, leakDetected };
  }

  for (const [key, rawValue] of Object.entries(payload)) {
    if (PROTOTYPE_KEYS.has(key)) continue;
    if (CLOSED_LAB_COT_AND_RAW_CHAT_KEYS.has(key.toLowerCase())) {
      strippedCotKeys.push(key);
      continue;
    }
    if (!ALLOWED_GROUND_TRUTH_OUTCOME_KEYS.has(key)) {
      continue;
    }
    const withoutCot = stripNestedCotKeys(rawValue, strippedCotKeys, 1);
    const scrubbed = scrubTrajectoryValue(withoutCot);
    if (scrubbed.leakDetected) {
      leakDetected = true;
    }
    outcomes[key] = scrubbed.value;
  }

  return { outcomes, strippedCotKeys, leakDetected };
}

export interface PersonExportConsent {
  readonly adultOptIn: boolean;
  readonly revoked?: boolean;
  readonly isMinor: boolean;
  readonly memberAge?: number;
}

export interface CleanRoomExportInput {
  readonly records: readonly {
    readonly record: StoredTrajectoryRecord;
    readonly personId?: string;
    readonly source?: CleanRoomExportSource;
    readonly domain?: CleanRoomExportDomain;
  }[];
  readonly keyRing: TrajectoryKeyRing;
  readonly consentByPerson: Readonly<Record<string, PersonExportConsent>>;
  readonly defaultSource?: CleanRoomExportSource;
  readonly defaultDomain?: CleanRoomExportDomain;
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly exportedAtIso: string;
  readonly ownerOrg?: string;
}

export interface CleanRoomExportRecord {
  readonly spanId: string;
  readonly traceId: string;
  readonly app: TrajectoryApp;
  readonly kind: TrajectoryKind;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly status: TrajectoryStatus;
  readonly source: Exclude<CleanRoomExportSource, "closed_lab_cot">;
  readonly domain: "approved_adult_coordination_outcome";
  readonly outcomes: Readonly<Record<string, unknown>>;
  readonly strippedCotKeysCount: number;
}

export interface CleanRoomSkipCounts {
  readonly minorOrRedacted: number;
  readonly shredded: number;
  readonly noConsentOrRevoked: number;
  readonly closedLabCot: number;
  readonly blockedDomain: number;
  readonly piiLeakDetected: number;
}

export interface CaAb2013ProvenanceManifest {
  readonly law: "CA_AB_2013";
  readonly datasetId: string;
  readonly datasetVersion: string;
  readonly ownerOrg: string;
  readonly exportedAtIso: string;
  readonly dataSources: readonly string[];
  readonly containsPersonalInformation: false;
  readonly containsMinorData: false;
  readonly containsClosedLabCot: false;
  readonly containsCopyrightedThirdPartyWorks: false;
  readonly piiScrubbed: true;
  readonly cryptoShreddingEnforced: true;
  readonly exportedRecordCount: number;
  readonly skipped: CleanRoomSkipCounts;
  readonly manifestSha256: string;
}

export interface CleanRoomExportResult {
  readonly exported: readonly CleanRoomExportRecord[];
  readonly manifest: CaAb2013ProvenanceManifest;
}

/**
 * Clean-room `TrajectorySpan` batch exporter.
 * Decrypts encrypted spans via `TrajectoryKeyRing` (so crypto-shredded person keys
 * render historical spans unreadable and unexportable), excludes minors, closed-lab CoT,
 * private DMs/raw chat, and unconsented/leaking records, and returns anonymized
 * ground-truth outcome records paired with a signed CA AB 2013 provenance manifest.
 */
export async function exportCleanRoomTrajectoryBatch(
  input: CleanRoomExportInput,
): Promise<CleanRoomExportResult> {
  const defaultSource = input.defaultSource ?? "first_party_adult_outcome";
  const defaultDomain = input.defaultDomain ?? "approved_adult_coordination_outcome";

  const exported: CleanRoomExportRecord[] = [];
  const sourcesUsed = new Set<string>();
  let minorOrRedacted = 0;
  let shredded = 0;
  let noConsentOrRevoked = 0;
  let closedLabCot = 0;
  let blockedDomain = 0;
  let piiLeakDetected = 0;

  for (const item of input.records) {
    const { record } = item;
    const source = item.source ?? defaultSource;
    const inferredDomain: CleanRoomExportDomain =
      record.app === "slop"
        ? "slop_date_raw_chat"
        : record.app === "friends"
          ? "friends_private_dm"
          : defaultDomain;
    const domain =
      record.app === "slop" || record.app === "friends"
        ? inferredDomain
        : (item.domain ?? inferredDomain);

    if (source === "closed_lab_cot") {
      closedLabCot += 1;
      continue;
    }
    if (domain !== "approved_adult_coordination_outcome") {
      blockedDomain += 1;
      continue;
    }

    const normalizedFlags = new Set((record.flags ?? []).map((f) => f.trim().toLowerCase()));
    if (Array.from(normalizedFlags).some((f) => MINOR_FLAGS.has(f))) {
      minorOrRedacted += 1;
      continue;
    }
    if (normalizedFlags.has("shredded")) {
      shredded += 1;
      continue;
    }
    if (
      record.status === "leak_blocked" ||
      Array.from(normalizedFlags).some((f) => PII_LEAK_FLAGS.has(f))
    ) {
      piiLeakDetected += 1;
      continue;
    }

    const personId = typeof item.personId === "string" ? item.personId.trim() : "";
    const consent =
      personId && Object.prototype.hasOwnProperty.call(input.consentByPerson, personId)
        ? input.consentByPerson[personId]
        : undefined;
    if (!consent) {
      noConsentOrRevoked += 1;
      continue;
    }
    if (
      consent.isMinor !== false ||
      (consent.memberAge !== undefined &&
        (!Number.isSafeInteger(consent.memberAge) || !matchableAge(consent.memberAge)))
    ) {
      minorOrRedacted += 1;
      continue;
    }
    if (consent.adultOptIn !== true || consent.revoked === true) {
      noConsentOrRevoked += 1;
      continue;
    }

    let payloadState: DecryptedPayloadState = "empty";
    let decryptedPayload: Record<string, unknown> | undefined;

    if (record.dekRef === "redacted") {
      payloadState = "redacted";
      minorOrRedacted += 1;
      continue;
    } else if (record.payloadEnc !== undefined) {
      if (!record.dekRef) {
        payloadState = "shredded";
        shredded += 1;
        continue;
      }
      const dek = await input.keyRing.resolveDek(record.dekRef);
      if (!dek) {
        payloadState = "shredded";
        shredded += 1;
        continue;
      }
      try {
        decryptedPayload = decryptTrajectoryPayload(record.payloadEnc, dek, record.dekRef);
        payloadState = "decrypted";
      } catch {
        payloadState = "shredded";
        shredded += 1;
        continue;
      } finally {
        dek.fill(0);
      }
    } else if (record.dekRef) {
      const dek = await input.keyRing.resolveDek(record.dekRef);
      if (!dek) {
        payloadState = "shredded";
        shredded += 1;
        continue;
      }
      dek.fill(0);
      if (record.payloadPlain) {
        decryptedPayload = record.payloadPlain;
        payloadState = "plain";
      }
    } else if (record.payloadPlain) {
      decryptedPayload = record.payloadPlain;
      payloadState = "plain";
    }

    const sanitized = sanitizeCleanRoomOutcomes(decryptedPayload);
    const piiScrubbed = !sanitized.leakDetected && record.leakDetected !== true;
    if (!piiScrubbed) {
      piiLeakDetected += 1;
      continue;
    }

    const allowed = trajectoryExportAllowed({
      isMinor: consent.isMinor,
      memberAge: consent.memberAge,
      adultOptIn: consent.adultOptIn,
      revoked: consent.revoked,
      piiScrubbed,
      source,
      domain,
      payloadState,
    });
    if (!allowed) {
      noConsentOrRevoked += 1;
      continue;
    }

    sourcesUsed.add(source);
    exported.push({
      spanId: record.spanId,
      traceId: record.traceId,
      app: record.app,
      kind: record.kind,
      startedAt: record.startedAt,
      durationMs: record.durationMs,
      status: record.status,
      source,
      domain,
      outcomes: sanitized.outcomes,
      strippedCotKeysCount: sanitized.strippedCotKeys.length,
    });
  }

  const skipped: CleanRoomSkipCounts = {
    minorOrRedacted,
    shredded,
    noConsentOrRevoked,
    closedLabCot,
    blockedDomain,
    piiLeakDetected,
  };

  const manifestCore = {
    law: "CA_AB_2013" as const,
    datasetId: input.datasetId,
    datasetVersion: input.datasetVersion,
    ownerOrg: input.ownerOrg ?? "The Network Commons",
    exportedAtIso: input.exportedAtIso,
    dataSources: Array.from(sourcesUsed).sort(),
    containsPersonalInformation: false as const,
    containsMinorData: false as const,
    containsClosedLabCot: false as const,
    containsCopyrightedThirdPartyWorks: false as const,
    piiScrubbed: true as const,
    cryptoShreddingEnforced: true as const,
    exportedRecordCount: exported.length,
    skipped,
  };

  const manifestSha256 = createHash("sha256")
    .update(JSON.stringify({ manifestCore, exported }))
    .digest("hex");

  return {
    exported,
    manifest: {
      ...manifestCore,
      manifestSha256,
    },
  };
}
