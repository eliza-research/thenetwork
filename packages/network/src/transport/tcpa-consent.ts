import { createHash } from "node:crypto";
import type { Clock } from "../../../core/src/clock.ts";
import { toAppId } from "../../../core/src/types.ts";
import { channelExpressConsentAllows } from "@thenetwork/core/rules/channelTransport";
import { refusalStopsLine } from "@thenetwork/core/rules/carrierConsent";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { detectKeyword, optOutPhrase } from "@thenetwork/platform/consent";
import { normalizeAddress } from "@thenetwork/blooio/phone";
import {
  TRANSPORT_CHANNELS,
  type BrandAppId,
  type TransportChannelId,
} from "./types.ts";

export type TcpaProofAction = "opt_in" | "opt_out_channel" | "universal_stop";

export interface TcpaConsentProofRecord {
  readonly id: string;
  readonly idempotencyKey?: string;
  readonly personIdHash?: string;
  readonly phoneHash: string;
  readonly channelType: TransportChannelId;
  readonly brandFamily: BrandAppId;
  readonly action: TcpaProofAction;
  readonly source: string;
  readonly ipHash?: string;
  readonly sessionHash?: string;
  readonly optInTextHash: string;
  readonly wordingVersion?: string;
  readonly revocationPhraseKind?: string;
  readonly proofHash: string;
  readonly recordedAtMs: number;
}

export interface TcpaOptInInput {
  readonly idempotencyKey?: string;
  readonly personId?: string;
  readonly phone: string;
  readonly channelType: TransportChannelId;
  readonly brandFamily: BrandAppId;
  readonly source: string;
  readonly ipAddress?: string;
  readonly sessionId?: string;
  readonly optInText: string;
  readonly wordingVersion?: string;
  readonly atMs?: number;
}

export interface TcpaChannelOptOutInput {
  readonly idempotencyKey?: string;
  readonly personId?: string;
  readonly phone: string;
  readonly channelType: TransportChannelId;
  readonly brandFamily: BrandAppId;
  readonly source: string;
  readonly ipAddress?: string;
  readonly sessionId?: string;
  readonly revocationText: string;
  readonly atMs?: number;
}

export interface TcpaUniversalStopInput {
  readonly idempotencyKey?: string;
  readonly personId?: string;
  readonly phone: string;
  readonly channelType: TransportChannelId;
  readonly brandFamily: BrandAppId;
  readonly source: string;
  readonly ipAddress?: string;
  readonly sessionId?: string;
  readonly revocationText: string;
  readonly revocationPhraseKind: string;
  readonly atMs?: number;
}

export interface ConsentEvaluation {
  readonly allowed: boolean;
  readonly reason:
    | "consented"
    | "universal_stop"
    | "channel_opted_out"
    | "no_express_consent";
  readonly consentAtMs?: number;
  readonly stopAtMs?: number;
}

export interface FccRevocationMatch {
  readonly revoked: boolean;
  readonly kind: "standard_keyword" | "fcc_natural_phrase" | "none";
  readonly reason: string;
}

const TIME_BOUND_RE = /\b(?:after|before|between|until|past|during)\s+(?:\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)?|midnight|noon|work|business\s+hours)\b/i;

const FCC_REASONABLE_MEANS_PHRASES: readonly { label: string; re: RegExp }[] = [
  { label: "fcc_leave_me_alone", re: /\b(?:please\s+)?leave\s+me\s+alone\b/i },
  { label: "fcc_lose_my_number", re: /\b(?:please\s+)?lose\s+my\s+(?:number|contact)\b/i },
  { label: "fcc_take_me_off", re: /\b(?:take|get|pull)\s+me\s+off\s+(?:this|your|the)\s+(?:list|texts?|messages?|alerts?|system)\b/i },
  { label: "fcc_remove_me", re: /\bremove\s+(?:me|my\s+number)\s+from\s+(?:this|your|the)?\s*(?:list|texts?|messages?|alerts?|system|all)\b/i },
  { label: "fcc_revoke_consent", re: /\b(?:i\s+)?(?:revoke|withdraw|rescind)\s+(?:my\s+)?(?:sms|text|messaging|communication|all)?\s*consent\b/i },
  { label: "fcc_do_not_contact", re: /\b(?:please\s+)?(?:do\s+not|don't|dont|never)\s+(?:contact|text|message|reach\s+out\s+to)\s+me(?:\s+(?:again|anymore|ever))?\b/i },
  { label: "fcc_opt_me_out", re: /\b(?:please\s+)?opt\s+me\s+out(?:\s+of\s+(?:everything|all|texts?|messages?))?\b/i },
  { label: "fcc_stop_contacting", re: /\b(?:please\s+)?stop\s+(?:contacting|messaging|texting|reaching\s+out\s+to)\s+me\b/i },
  { label: "fcc_wrong_number_stop", re: /\bwrong\s+number\b.*\b(?:stop|do\s+not|don't|dont|remove)\b/i },
];

// A negated revocation ("don't stop texting me", "never opt me out", "please don't take me off
// this list") asks to KEEP the messages, so the negated span is removed before matching; any
// separate unnegated revocation in the same message still counts. Genuine refusals are not
// negated revocations: "don't text me" / "never contact me" have no revocation verb to negate.
const NEGATED_REVOCATION_RE =
  /\b(?:don't|dont|do\s+not|won't|can't|cannot|can\s+not|never|not)\s+(?:you\s+dare\s+)?(?:ever\s+)?(?:(?:want|need|have)\s+(?:you\s+)?to\s+|to\s+)?(?:ever\s+)?(?:please\s+)?(?:(?:stop|quit|cease)(?:\s+(?:contacting|messaging|texting|reaching\s+out\s+to))?(?:\s+me)?|leave\s+me\s+alone|(?:take|get|pull)\s+me\s+off(?:\s+(?:this|your|the)\s+(?:list|texts?|messages?|alerts?|system))?|remove\s+(?:me|my\s+number)(?:\s+from\s+(?:this|your|the)?\s*(?:list|texts?|messages?|alerts?|system|all))?|(?:lose|delete|erase)\s+my\s+(?:number|contact)|opt\s+me\s+out(?:\s+of\s+(?:everything|all|texts?|messages?))?|(?:revoke|withdraw|rescind)\s+(?:my\s+)?(?:sms|text|messaging|communication|all)?\s*consent|unsubscribe(?:\s+me)?|be\s+(?:removed|taken\s+off|opted\s+out|unsubscribed)(?:\s+(?:from|off)\s+(?:this|your|the)\s+(?:list|texts?|messages?|alerts?|system))?)\b/gi;

/**
 * Deterministic FCC TCPA consent-revocation detector covering standard carrier keywords
 * (`STOP`, `STOPALL`, `UNSUBSCRIBE`, `QUIT`, `END`, Spanish `PARA`/`NO MAS`) and non-standard
 * reasonable-means phrases under FCC 2024/2025 revocation rules. Time-bounded quiet-hours requests
 * ("don't text me after 10 pm") are excluded via `refusalStopsLine`.
 */
export function detectFccRevocation(text: string): FccRevocationMatch {
  const folded = text.trim().replace(/[‘’ʼ]/g, "'");
  const trimmed = folded.replace(NEGATED_REVOCATION_RE, " ").replace(/\s+/g, " ").trim();
  const negated = trimmed !== folded;
  if (!trimmed) {
    return { revoked: false, kind: "none", reason: negated ? "negated_revocation" : "empty" };
  }
  const kw = detectKeyword(trimmed);
  if (kw === "stop" || kw === "stop_all") {
    return { revoked: true, kind: "standard_keyword", reason: `keyword:${kw}` };
  }
  if (optOutPhrase(trimmed)) {
    return { revoked: true, kind: "fcc_natural_phrase", reason: "core_opt_out_phrase" };
  }
  const timeBounded = TIME_BOUND_RE.test(trimmed);
  for (const { label, re } of FCC_REASONABLE_MEANS_PHRASES) {
    if (re.test(trimmed)) {
      if (refusalStopsLine(true, timeBounded)) {
        return { revoked: true, kind: "fcc_natural_phrase", reason: label };
      }
      return { revoked: false, kind: "none", reason: "time_bounded_quiet_hours" };
    }
  }
  return { revoked: false, kind: "none", reason: negated ? "negated_revocation" : "no_revocation" };
}

export function hashConsentField(raw: string): string {
  return createHash("sha256").update(raw.trim()).digest("hex");
}

export function hashPhoneIdentifier(phone: string): string {
  const normalized = normalizeAddress(phone).trim().toLowerCase();
  return hashConsentField(normalized);
}

function computeProofHash(parts: {
  personIdHash?: string;
  phoneHash: string;
  channelType: TransportChannelId;
  brandFamily: BrandAppId;
  action: TcpaProofAction;
  source: string;
  ipHash?: string;
  sessionHash?: string;
  optInTextHash: string;
  wordingVersion?: string;
  revocationPhraseKind?: string;
  recordedAtMs: number;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "tcpa-proof-v1",
        parts.personIdHash ?? null,
        parts.phoneHash,
        parts.channelType,
        parts.brandFamily,
        parts.action,
        parts.source,
        parts.ipHash ?? null,
        parts.sessionHash ?? null,
        parts.optInTextHash,
        parts.wordingVersion ?? null,
        parts.revocationPhraseKind ?? null,
        parts.recordedAtMs,
      ]),
    )
    .digest("hex");
}

export interface TcpaConsentStore {
  recordOptIn(input: TcpaOptInInput): Promise<TcpaConsentProofRecord>;
  recordChannelOptOut(input: TcpaChannelOptOutInput): Promise<TcpaConsentProofRecord>;
  recordUniversalStop(input: TcpaUniversalStopInput): Promise<TcpaConsentProofRecord>;
  evaluateConsent(
    phone: string,
    channelType: TransportChannelId,
    brandFamily: BrandAppId,
  ): Promise<ConsentEvaluation>;
  consentedChannelsFor(
    phone: string,
    brandFamily: BrandAppId,
  ): Promise<Set<TransportChannelId>>;
  isGloballyStopped(
    phone: string,
    brandFamily: BrandAppId,
    channelType?: TransportChannelId,
  ): Promise<boolean>;
  listProofs(phone: string): Promise<TcpaConsentProofRecord[]>;
}

function resolveConsentFromRecords(
  records: readonly TcpaConsentProofRecord[],
  channelType: TransportChannelId,
  brandFamily: BrandAppId,
): ConsentEvaluation {
  let latestChannelOptIn: number | undefined;
  let latestChannelOptOut: number | undefined;
  let latestGlobalStop: number | undefined;

  for (const r of records) {
    if (r.action === "universal_stop") {
      if (latestGlobalStop === undefined || r.recordedAtMs >= latestGlobalStop) {
        latestGlobalStop = r.recordedAtMs;
      }
      continue;
    }
    if (r.channelType !== channelType || r.brandFamily !== brandFamily) continue;
    if (r.action === "opt_in") {
      if (latestChannelOptIn === undefined || r.recordedAtMs >= latestChannelOptIn) {
        latestChannelOptIn = r.recordedAtMs;
      }
    } else if (r.action === "opt_out_channel") {
      if (latestChannelOptOut === undefined || r.recordedAtMs >= latestChannelOptOut) {
        latestChannelOptOut = r.recordedAtMs;
      }
    }
  }

  if (latestChannelOptIn === undefined) {
    return {
      allowed: false,
      reason: latestGlobalStop !== undefined ? "universal_stop" : "no_express_consent",
      ...(latestGlobalStop !== undefined ? { stopAtMs: latestGlobalStop } : {}),
    };
  }

  if (latestChannelOptOut !== undefined && latestChannelOptOut >= latestChannelOptIn) {
    return {
      allowed: false,
      reason: "channel_opted_out",
      consentAtMs: latestChannelOptIn,
      stopAtMs: latestChannelOptOut,
    };
  }

  const globalStopped = latestGlobalStop !== undefined;
  // spec/channelTransport.md, "Channel-scoped express consent requires opt-in and yields to universal STOP"
  const allowed = channelExpressConsentAllows(
    true,
    globalStopped,
    latestChannelOptIn,
    latestGlobalStop ?? 0,
  );
  if (!allowed) {
    return {
      allowed: false,
      reason: "universal_stop",
      consentAtMs: latestChannelOptIn,
      stopAtMs: latestGlobalStop,
    };
  }
  return {
    allowed: true,
    reason: "consented",
    consentAtMs: latestChannelOptIn,
    ...(latestGlobalStop !== undefined ? { stopAtMs: latestGlobalStop } : {}),
  };
}

function assertTcpaIdempotencyMatch(
  existing: TcpaConsentProofRecord,
  input: {
    personId?: string;
    phone: string;
    channelType: TransportChannelId;
    brandFamily: BrandAppId;
    action: TcpaProofAction;
    source: string;
    text: string;
    wordingVersion?: string;
    revocationPhraseKind?: string;
    atMs?: number;
  },
): void {
  if (
    existing.personIdHash !== (input.personId ? hashConsentField(input.personId) : undefined) ||
    existing.phoneHash !== hashPhoneIdentifier(input.phone) ||
    existing.channelType !== input.channelType ||
    existing.brandFamily !== input.brandFamily ||
    existing.action !== input.action ||
    existing.source !== input.source ||
    existing.optInTextHash !== hashConsentField(input.text) ||
    (input.wordingVersion !== undefined && (existing.wordingVersion ?? "") !== input.wordingVersion) ||
    existing.revocationPhraseKind !== (input.revocationPhraseKind || undefined) ||
    (input.atMs !== undefined && existing.recordedAtMs !== input.atMs)
  ) {
    throw new Error("tcpa_idempotency_conflict");
  }
}

export class MemoryTcpaConsentStore implements TcpaConsentStore {
  private readonly records: TcpaConsentProofRecord[] = [];
  private readonly byIdempotencyKey = new Map<string, TcpaConsentProofRecord>();
  private seq = 0;
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  private append(
    input: {
      idempotencyKey?: string;
      personId?: string;
      phone: string;
      channelType: TransportChannelId;
      brandFamily: BrandAppId;
      action: TcpaProofAction;
      source: string;
      ipAddress?: string;
      sessionId?: string;
      text: string;
      wordingVersion?: string;
      revocationPhraseKind?: string;
      atMs?: number;
    },
  ): TcpaConsentProofRecord {
    if (input.idempotencyKey !== undefined) {
      const existing = this.byIdempotencyKey.get(input.idempotencyKey);
      if (existing) {
        assertTcpaIdempotencyMatch(existing, input);
        return existing;
      }
    }
    const recordedAtMs = input.atMs ?? this.clock.now();
    const personIdHash = input.personId ? hashConsentField(input.personId) : undefined;
    const phoneHash = hashPhoneIdentifier(input.phone);
    const ipHash = input.ipAddress ? hashConsentField(input.ipAddress) : undefined;
    const sessionHash = input.sessionId ? hashConsentField(input.sessionId) : undefined;
    const optInTextHash = hashConsentField(input.text);
    const proofHash = computeProofHash({
      personIdHash,
      phoneHash,
      channelType: input.channelType,
      brandFamily: input.brandFamily,
      action: input.action,
      source: input.source,
      ipHash,
      sessionHash,
      optInTextHash,
      wordingVersion: input.wordingVersion,
      revocationPhraseKind: input.revocationPhraseKind,
      recordedAtMs,
    });
    const record: TcpaConsentProofRecord = {
      id: `tcpa_${++this.seq}_${proofHash.slice(0, 12)}`,
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(personIdHash ? { personIdHash } : {}),
      phoneHash,
      channelType: input.channelType,
      brandFamily: input.brandFamily,
      action: input.action,
      source: input.source,
      ...(ipHash ? { ipHash } : {}),
      ...(sessionHash ? { sessionHash } : {}),
      optInTextHash,
      ...(input.wordingVersion ? { wordingVersion: input.wordingVersion } : {}),
      ...(input.revocationPhraseKind ? { revocationPhraseKind: input.revocationPhraseKind } : {}),
      proofHash,
      recordedAtMs,
    };
    this.records.push(record);
    if (input.idempotencyKey !== undefined) {
      this.byIdempotencyKey.set(input.idempotencyKey, record);
    }
    return record;
  }

  async recordOptIn(input: TcpaOptInInput): Promise<TcpaConsentProofRecord> {
    return this.append({ ...input, action: "opt_in", text: input.optInText });
  }

  async recordChannelOptOut(input: TcpaChannelOptOutInput): Promise<TcpaConsentProofRecord> {
    return this.append({ ...input, action: "opt_out_channel", text: input.revocationText });
  }

  async recordUniversalStop(input: TcpaUniversalStopInput): Promise<TcpaConsentProofRecord> {
    return this.append({
      ...input,
      action: "universal_stop",
      text: input.revocationText,
      revocationPhraseKind: input.revocationPhraseKind,
    });
  }

  async listProofs(phone: string): Promise<TcpaConsentProofRecord[]> {
    const phoneHash = hashPhoneIdentifier(phone);
    return this.records.filter((r) => r.phoneHash === phoneHash);
  }

  async evaluateConsent(
    phone: string,
    channelType: TransportChannelId,
    brandFamily: BrandAppId,
  ): Promise<ConsentEvaluation> {
    const rows = await this.listProofs(phone);
    return resolveConsentFromRecords(rows, channelType, brandFamily);
  }

  async consentedChannelsFor(
    phone: string,
    brandFamily: BrandAppId,
  ): Promise<Set<TransportChannelId>> {
    const rows = await this.listProofs(phone);
    const out = new Set<TransportChannelId>();
    for (const ch of TRANSPORT_CHANNELS) {
      if (resolveConsentFromRecords(rows, ch, brandFamily).allowed) {
        out.add(ch);
      }
    }
    return out;
  }

  async isGloballyStopped(
    phone: string,
    brandFamily: BrandAppId,
    channelType?: TransportChannelId,
  ): Promise<boolean> {
    const rows = await this.listProofs(phone);
    if (channelType) {
      return resolveConsentFromRecords(rows, channelType, brandFamily).reason === "universal_stop";
    }
    let latestStop: number | undefined;
    let latestOptIn: number | undefined;
    for (const r of rows) {
      if (r.action === "universal_stop") {
        if (latestStop === undefined || r.recordedAtMs >= latestStop) latestStop = r.recordedAtMs;
      } else if (r.action === "opt_in" && r.brandFamily === brandFamily) {
        if (latestOptIn === undefined || r.recordedAtMs >= latestOptIn) latestOptIn = r.recordedAtMs;
      }
    }
    if (latestStop === undefined) return false;
    return latestOptIn === undefined || latestOptIn <= latestStop;
  }
}

interface PgTcpaRow {
  id: string;
  idempotency_key: string | null;
  person_id_hash: string | null;
  phone_hash: string;
  channel_type: TransportChannelId;
  brand_family: string;
  action: TcpaProofAction;
  source: string;
  ip_hash: string | null;
  session_hash: string | null;
  opt_in_text_hash: string;
  wording_version: string | null;
  revocation_phrase_kind: string | null;
  proof_hash: string;
  recorded_at: Date | string;
}

function rowToRecord(r: PgTcpaRow): TcpaConsentProofRecord {
  // Historical proofs retain the signed brand family, including its original hash.
  const brandFamily = toAppId(r.brand_family);
  if (!brandFamily) throw new Error("Unknown consent proof brand");
  return {
    id: r.id,
    ...(r.idempotency_key !== null ? { idempotencyKey: r.idempotency_key } : {}),
    ...(r.person_id_hash ? { personIdHash: r.person_id_hash } : {}),
    phoneHash: r.phone_hash,
    channelType: r.channel_type,
    brandFamily,
    action: r.action,
    source: r.source,
    ...(r.ip_hash ? { ipHash: r.ip_hash } : {}),
    ...(r.session_hash ? { sessionHash: r.session_hash } : {}),
    optInTextHash: r.opt_in_text_hash,
    ...(r.wording_version ? { wordingVersion: r.wording_version } : {}),
    ...(r.revocation_phrase_kind ? { revocationPhraseKind: r.revocation_phrase_kind } : {}),
    proofHash: r.proof_hash,
    recordedAtMs: new Date(r.recorded_at).getTime(),
  };
}

/**
 * Postgres-backed immutable TCPA consent & revocation proof store (`platform.tcpa_consent_proofs`,
 * migration `0133_tcpa_consent_proofs.sql`). Strictly append-only and Clock-driven.
 */
export class PgTcpaConsentStore implements TcpaConsentStore {
  private seq = 0;
  private readonly sql: SQL;
  private readonly clock: Clock;

  constructor(sql: SQL, clock: Clock) {
    this.sql = sql;
    this.clock = clock;
  }

  private async append(input: {
    idempotencyKey?: string;
    personId?: string;
    phone: string;
    channelType: TransportChannelId;
    brandFamily: BrandAppId;
    action: TcpaProofAction;
    source: string;
    ipAddress?: string;
    sessionId?: string;
    text: string;
    wordingVersion?: string;
    revocationPhraseKind?: string;
    atMs?: number;
  }): Promise<TcpaConsentProofRecord> {
    if (input.idempotencyKey !== undefined) {
      const [existing] = await this.sql<PgTcpaRow[]>`
        select * from platform.tcpa_consent_proofs
        where idempotency_key = ${input.idempotencyKey}
      `;
      if (existing) {
        const record = rowToRecord(existing);
        assertTcpaIdempotencyMatch(record, input);
        return record;
      }
    }
    const recordedAtMs = input.atMs ?? this.clock.now();
    const personIdHash = input.personId ? hashConsentField(input.personId) : null;
    const phoneHash = hashPhoneIdentifier(input.phone);
    const ipHash = input.ipAddress ? hashConsentField(input.ipAddress) : null;
    const sessionHash = input.sessionId ? hashConsentField(input.sessionId) : null;
    const optInTextHash = hashConsentField(input.text);
    const proofHash = computeProofHash({
      personIdHash: personIdHash ?? undefined,
      phoneHash,
      channelType: input.channelType,
      brandFamily: input.brandFamily,
      action: input.action,
      source: input.source,
      ipHash: ipHash ?? undefined,
      sessionHash: sessionHash ?? undefined,
      optInTextHash,
      wordingVersion: input.wordingVersion,
      revocationPhraseKind: input.revocationPhraseKind,
      recordedAtMs,
    });
    const id = `tcpa_${++this.seq}_${proofHash.slice(0, 16)}`;
    const [inserted] = await this.sql<PgTcpaRow[]>`
      insert into platform.tcpa_consent_proofs (
        id, idempotency_key, person_id_hash, phone_hash, channel_type, brand_family,
        action, source, ip_hash, session_hash, opt_in_text_hash, wording_version,
        revocation_phrase_kind, proof_hash, recorded_at
      )
      values (
        ${id}, ${input.idempotencyKey ?? null}, ${personIdHash}, ${phoneHash},
        ${input.channelType}, ${input.brandFamily}, ${input.action}, ${input.source},
        ${ipHash}, ${sessionHash}, ${optInTextHash}, ${input.wordingVersion ?? null},
        ${input.revocationPhraseKind ?? null}, ${proofHash}, ${new Date(recordedAtMs)}
      )
      on conflict (idempotency_key) do nothing
      returning *
    `;
    if (inserted) return rowToRecord(inserted);
    const [existing] = await this.sql<PgTcpaRow[]>`
      select * from platform.tcpa_consent_proofs
      where idempotency_key = ${input.idempotencyKey ?? null}
    `;
    if (!existing) throw new Error(`Failed to persist TCPA consent proof ${id}`);
    const record = rowToRecord(existing);
    assertTcpaIdempotencyMatch(record, input);
    return record;
  }

  recordOptIn(input: TcpaOptInInput): Promise<TcpaConsentProofRecord> {
    return this.append({ ...input, action: "opt_in", text: input.optInText });
  }

  recordChannelOptOut(input: TcpaChannelOptOutInput): Promise<TcpaConsentProofRecord> {
    return this.append({ ...input, action: "opt_out_channel", text: input.revocationText });
  }

  recordUniversalStop(input: TcpaUniversalStopInput): Promise<TcpaConsentProofRecord> {
    return this.append({
      ...input,
      action: "universal_stop",
      text: input.revocationText,
      revocationPhraseKind: input.revocationPhraseKind,
    });
  }

  async listProofs(phone: string): Promise<TcpaConsentProofRecord[]> {
    const phoneHash = hashPhoneIdentifier(phone);
    const rows = await this.sql<PgTcpaRow[]>`
      select * from platform.tcpa_consent_proofs
      where phone_hash = ${phoneHash}
      order by recorded_at asc, id asc
    `;
    return rows.map(rowToRecord);
  }

  async evaluateConsent(
    phone: string,
    channelType: TransportChannelId,
    brandFamily: BrandAppId,
  ): Promise<ConsentEvaluation> {
    const rows = await this.listProofs(phone);
    return resolveConsentFromRecords(rows, channelType, brandFamily);
  }

  async consentedChannelsFor(
    phone: string,
    brandFamily: BrandAppId,
  ): Promise<Set<TransportChannelId>> {
    const rows = await this.listProofs(phone);
    const out = new Set<TransportChannelId>();
    for (const ch of TRANSPORT_CHANNELS) {
      if (resolveConsentFromRecords(rows, ch, brandFamily).allowed) {
        out.add(ch);
      }
    }
    return out;
  }

  async isGloballyStopped(
    phone: string,
    brandFamily: BrandAppId,
    channelType?: TransportChannelId,
  ): Promise<boolean> {
    const rows = await this.listProofs(phone);
    if (channelType) {
      return resolveConsentFromRecords(rows, channelType, brandFamily).reason === "universal_stop";
    }
    let latestStop: number | undefined;
    let latestOptIn: number | undefined;
    for (const r of rows) {
      if (r.action === "universal_stop") {
        if (latestStop === undefined || r.recordedAtMs >= latestStop) latestStop = r.recordedAtMs;
      } else if (r.action === "opt_in" && r.brandFamily === brandFamily) {
        if (latestOptIn === undefined || r.recordedAtMs >= latestOptIn) latestOptIn = r.recordedAtMs;
      }
    }
    if (latestStop === undefined) return false;
    return latestOptIn === undefined || latestOptIn <= latestStop;
  }
}
