// Postgres-backed live vouching store & engine adapter (migration 0144).
//
// Design invariants:
// - Powered by the pure mode policy rules in `packages/network/src/vouching-modes.ts`.
// - Person-scoped in `platform.member_vouch_standing`, `platform.member_vouches`, and
//   `platform.member_vouch_ledger` so trust standing follows one verified person across all doors.
// - Zero plaintext PII: never stores phone numbers, emails, names, or free-text notes; pre-signup
//   phone vouches use 64-char keyed HMAC-SHA256 `vouchee_phone_hash` and automatically bind on join.
// - All mutations run inside transactions with per-person advisory locks and idempotent ledger keys.
// - Safe under PostgreSQL FORCE ROW LEVEL SECURITY for both `network_service` and `platform_service`.
import { randomBytes, randomUUID } from "node:crypto";
import { canBeMatched, type AppId, type Edge, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { keyedHash } from "@thenetwork/platform/phone";
import {
  activeValidIncomingVouches,
  computeVouchAllowance,
  evaluateMemberAccess,
  RECOMMENDED_LAUNCH_VOUCHING_MODE,
  resolveVouchingConfig,
  vouchingModeFromEnv,
  vouchingPolicySummary,
  type AbuseRevocationReport,
  type MemberVouchAccess,
  type NetworkVouchingModeSetting,
  type VouchAllowanceBreakdown,
  type VouchingMode,
  type VouchingModeConfig,
  type VouchingPolicyEnv,
  type VouchingPolicySummary,
  type VouchMemberRecord,
  type VouchRecord,
  type VouchStatus,
} from "../src/vouching-modes.ts";

const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_DIGITS = "23456789";
const VOUCH_CODE_PREFIX = "VCH-";
const MAX_REASON_LEN = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Generate an 8-char alternating letter-digit code (e.g. `K7M4P9Q2`) that never resembles a phone number. */
export function generateVouchCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    const alphabet = i % 2 === 0 ? CODE_LETTERS : CODE_DIGITS;
    out += alphabet[bytes[i]! % alphabet.length]!;
  }
  return out;
}

export function formatVouchCode(code: string): string {
  const clean = normalizeVouchCode(code) ?? code.trim().toUpperCase();
  return `${VOUCH_CODE_PREFIX}${clean}`;
}

export function normalizeVouchCode(raw: string): string | undefined {
  const trimmed = raw.trim().toUpperCase().replace(/^VCH[-_]?/, "");
  if (!/^[A-Z2-9]{6,12}$/.test(trimmed)) return undefined;
  return trimmed;
}

function clampReason(reason: string): string {
  const clean = reason.replace(/[\r\n\u0000]+/g, " ").trim();
  return clean.length > MAX_REASON_LEN ? clean.slice(0, MAX_REASON_LEN) : clean;
}

function isOptionalTableError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42501" || code === "42703";
}

interface StandingRow {
  person_id: string;
  vouch_code: string | null;
  is_seed_voucher: boolean;
  seed_allowance: number | null;
  clean_meetups: number;
  abuse_strikes: number;
  slashed_vouches: number;
  vouching_revoked: boolean;
  vouching_revoked_reason: string | null;
}

interface VouchDbRow {
  id: string;
  voucher_person_id: string;
  vouchee_person_id: string | null;
  vouchee_phone_hash: string | null;
  status: VouchStatus;
  created_at: Date | string;
  revoked_at: Date | string | null;
  revoked_reason: string | null;
}

interface PersonInfoRow {
  id: string;
  lowest_age: number | null;
  age_verified_at: Date | string | null;
  phone_hash: string | null;
  created_at: Date | string;
  deleted_at: Date | string | null;
}

export interface VouchingStoreOptions {
  sql: SQL;
  hashKey: string;
  env?: VouchingPolicyEnv;
  mode?: NetworkVouchingModeSetting;
  configOverrides?: Partial<Record<VouchingMode, Partial<VouchingModeConfig>>>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface PersonVouchStatus {
  mode: VouchingMode;
  vouchCode: string;
  access: MemberVouchAccess;
  allowance: VouchAllowanceBreakdown;
  activeVoucheesCount: number;
  cleanMeetups: number;
  abuseStrikes: number;
  vouchingRevoked: boolean;
  isSeedVoucher: boolean;
}

export type LiveIssueVouchTarget =
  | { kind: "phone"; e164: string }
  | { kind: "code"; code: string }
  | { kind: "person"; personId: string };

export type LiveIssueVouchResult =
  | {
    ok: true;
    vouchId: string;
    voucheePersonId: string | null;
    preSignup: boolean;
    allowanceRemaining: number;
    maxAllowance: number;
  }
  | {
    ok: false;
    error:
      | "vouching_off"
      | "self_vouch"
      | "voucher_not_found"
      | "vouchee_not_found"
      | "voucher_blocked"
      | "vouchee_blocked"
      | "under_age"
      | "vouching_revoked"
      | "voucher_not_eligible"
      | "duplicate_vouch"
      | "no_allowance_remaining";
    ineligibleReason?: VouchAllowanceBreakdown["ineligibleReason"];
    maxAllowance: number;
  };

export interface VouchCohortStats {
  mode: NetworkVouchingModeSetting;
  enabled: boolean;
  recommendedLaunchMode: VouchingMode;
  seedVouchers: number;
  activeVouches: number;
  pendingPreSignupVouches: number;
  revokedAbuseVouches: number;
  suspendedVouchers: number;
}

export interface SnapshotVouchEvaluation {
  mode: VouchingMode;
  accessByMember: Map<MemberId, MemberVouchAccess>;
  vouchedForEdges: Edge[];
}

function msOf(value: Date | string | null | undefined): number {
  if (!value) return 0;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/** Format member-facing reply for `MY VOUCHES` / `VOUCHES` (leak-free: zero other-member PII). */
export function formatMyVouchesReply(status: PersonVouchStatus, cfg: VouchingModeConfig): string {
  const rem = status.allowance.remaining;
  const remLabel = `${rem} ${rem === 1 ? "vouch" : "vouches"} remaining`;
  const activeLabel = `Active vouchees: ${status.activeVoucheesCount}.`;
  const cap = status.isSeedVoucher ? cfg.maxSeedAllowance : cfg.maxMemberAllowance;
  const earnHint = cfg.earnedPerCleanMeetup > 0
    ? `Complete clean meetups to earn +${cfg.earnedPerCleanMeetup} more (up to ${cap}).`
    : "";
  const codePart = `Your vouch code: ${formatVouchCode(status.vouchCode)}.`;

  if (status.vouchingRevoked || status.allowance.ineligibleReason === "vouching_revoked") {
    return `Your vouching privileges are currently suspended (0 vouches remaining). ${activeLabel}`;
  }
  if (status.allowance.ineligibleReason === "banned" || status.allowance.ineligibleReason === "safety_hold") {
    return `Vouching is currently unavailable on your account (0 vouches remaining). ${activeLabel}`;
  }
  if (status.allowance.ineligibleReason === "under_age") {
    return "Vouching is only available for eligible 18+ members.";
  }
  if (status.allowance.ineligibleReason === "not_admitted") {
    const unlock = status.access.requiresVerification
      ? "Get a vouch from an active member or verify your ID to unlock matching and vouching."
      : "Get a vouch from an active member to unlock matching and vouching.";
    return `You have 0 vouches remaining. ${activeLabel} ${unlock} ${codePart}`;
  }
  if (status.allowance.ineligibleReason === "needs_clean_meetup") {
    const needed = Math.max(1, cfg.unvouchedMinCleanMeetupsToVouch - status.cleanMeetups);
    const earnTail = cfg.earnedPerCleanMeetup > 0
      ? ` — earn +${cfg.earnedPerCleanMeetup} more per meetup, up to ${cap}`
      : "";
    return `You have 0 vouches available yet. Complete ${needed} clean ${needed === 1 ? "meetup" : "meetups"} to unlock vouching${earnTail}. ${activeLabel} ${codePart}`.replace(/\s+/g, " ").trim();
  }
  const usage = rem > 0 ? 'Text "vouch +1..." or "vouch VCH-..." to vouch for someone.' : "";
  return `You have ${remLabel}. ${activeLabel} ${earnHint} ${codePart} ${usage}`.replace(/\s+/g, " ").trim();
}

/** Format member-facing reply for `VOUCH <phone or code>` (leak-free: never echoes raw phone or other member names). */
export function formatIssueVouchReply(result: LiveIssueVouchResult, earnedPerCleanMeetup = 1): string {
  if (result.ok) {
    const rem = result.allowanceRemaining;
    const remText = `${rem} ${rem === 1 ? "vouch" : "vouches"} remaining`;
    const earn = earnedPerCleanMeetup > 0
      ? ` Complete clean meetups to earn +${earnedPerCleanMeetup} more (up to ${result.maxAllowance}).`
      : "";
    return `Vouch recorded! You have ${remText}.${earn}`;
  }
  switch (result.error) {
    case "vouching_off":
      return "Vouching is currently turned off, so vouches aren’t needed right now.";
    case "self_vouch":
      return "You can’t vouch for yourself.";
    case "under_age":
      return "Vouching is only available for eligible 18+ members.";
    case "voucher_blocked":
      return "Vouching isn’t available on your account right now.";
    case "vouching_revoked":
      return "Your vouching privileges are currently suspended.";
    case "voucher_not_eligible":
      if (result.ineligibleReason === "needs_clean_meetup") {
        return "You can start vouching after completing your first clean meetup. Text MY VOUCHES anytime to check your status.";
      }
      if (result.ineligibleReason === "not_admitted") {
        return "Your account needs to be admitted to matching before you can vouch for others. Text MY VOUCHES for details.";
      }
      return "You aren’t eligible to vouch right now. Text MY VOUCHES for details.";
    case "no_allowance_remaining":
      return `You’re out of vouches right now (0 remaining). Complete a clean meetup to earn +${earnedPerCleanMeetup} more (up to ${result.maxAllowance}).`;
    case "duplicate_vouch":
      return "You’ve already vouched for them.";
    case "vouchee_not_found":
      return 'I couldn’t find that vouch code. Double-check the code or text "vouch" with their +1 phone number.';
    case "vouchee_blocked":
    case "voucher_not_found":
      return "I couldn’t issue a vouch for that recipient right now.";
  }
}

export class VouchingStore {
  private readonly sql: SQL;
  private readonly hashKey: string;
  private mode: NetworkVouchingModeSetting;
  private readonly configOverrides?: Partial<Record<VouchingMode, Partial<VouchingModeConfig>>>;
  private readonly now: () => number;
  private readonly log?: (line: string) => void;

  constructor(opts: VouchingStoreOptions) {
    this.sql = opts.sql;
    this.hashKey = opts.hashKey;
    this.mode = opts.mode ?? vouchingModeFromEnv(opts.env);
    this.configOverrides = opts.configOverrides;
    this.now = opts.now ?? Date.now;
    this.log = opts.log;
  }

  getMode(): NetworkVouchingModeSetting {
    return this.mode;
  }

  setMode(mode: NetworkVouchingModeSetting): void {
    this.mode = mode;
  }

  isEnabled(): boolean {
    return this.mode !== "off";
  }

  activeMode(): VouchingMode | null {
    return this.mode === "off" ? null : this.mode;
  }

  policySummary(): VouchingPolicySummary {
    return vouchingPolicySummary({ NETWORK_VOUCHING_MODE: this.mode }, this.configOverrides);
  }

  config(mode?: VouchingMode): VouchingModeConfig {
    const resolved = mode ?? this.activeMode() ?? RECOMMENDED_LAUNCH_VOUCHING_MODE;
    return resolveVouchingConfig(resolved, this.configOverrides?.[resolved]);
  }

  phoneHash(e164: string): string {
    return keyedHash(this.hashKey, `phone:${e164}`);
  }

  private async runInTx<T>(tx: SQL | undefined, fn: (t: SQL) => Promise<T>): Promise<T> {
    if (tx) return fn(tx);
    return this.sql.begin(fn);
  }

  private async ensureStandingRow(tx: SQL, personId: string, nowDate: Date): Promise<StandingRow> {
    const [existing] = await tx<StandingRow[]>`
      select person_id::text as person_id, vouch_code, is_seed_voucher, seed_allowance,
        clean_meetups, abuse_strikes, slashed_vouches, vouching_revoked, vouching_revoked_reason
      from platform.member_vouch_standing
      where person_id = ${personId}::uuid`;
    if (existing && existing.vouch_code) return existing;

    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateVouchCode();
      try {
        const [saved] = await tx<StandingRow[]>`
          insert into platform.member_vouch_standing (person_id, vouch_code, created_at, updated_at)
          values (${personId}::uuid, ${candidate}, ${nowDate}, ${nowDate})
          on conflict (person_id) do update set
            vouch_code = coalesce(platform.member_vouch_standing.vouch_code, excluded.vouch_code),
            updated_at = excluded.updated_at
          returning person_id::text as person_id, vouch_code, is_seed_voucher, seed_allowance,
            clean_meetups, abuse_strikes, slashed_vouches, vouching_revoked, vouching_revoked_reason`;
        if (saved?.vouch_code) return saved;
      } catch (err) {
        const pgCode = (err as { code?: unknown } | null)?.code;
        if (pgCode === "23505" && attempt < 7) continue;
        throw err;
      }
    }
    throw new Error("Failed to allocate unique member vouch code");
  }

  private async safetyFlagsForPeople(
    tx: SQL,
    personIds: readonly string[],
    phoneHashesByPerson: ReadonlyMap<string, string | readonly string[] | null>,
  ): Promise<{ banned: Set<string>; safetyHeld: Set<string>; minorSignals: Set<string> }> {
    const banned = new Set<string>();
    const safetyHeld = new Set<string>();
    const minorSignals = new Set<string>();
    if (!personIds.length) return { banned, safetyHeld, minorSignals };

    const allHashesByPerson = new Map<string, Set<string>>();
    const hashesSet = new Set<string>();
    const addHash = (pid: string, hash: string | null | undefined) => {
      if (!hash) return;
      hashesSet.add(hash);
      let set = allHashesByPerson.get(pid);
      if (!set) {
        set = new Set<string>();
        allHashesByPerson.set(pid, set);
      }
      set.add(hash);
    };
    for (const [pid, val] of phoneHashesByPerson) {
      if (typeof val === "string") addHash(pid, val);
      else if (Array.isArray(val)) for (const h of val) addHash(pid, h);
    }

    try {
      const phoneRows = await tx<{ person_id: string; e164: string }[]>`
        select person_id::text as person_id, e164
        from platform.phone_identities
        where person_id = any(${tx.array([...personIds], "TEXT")}::uuid[])`;
      for (const row of phoneRows) {
        if (row.e164) addHash(row.person_id, this.phoneHash(row.e164));
      }
    } catch (err) {
      if (!isOptionalTableError(err)) throw err;
    }

    const hashes = [...hashesSet];
    const banRows = await tx<{ person_id: string | null; phone_hash: string | null }[]>`
      select person_id::text as person_id, phone_hash
      from platform.bans
      where person_id = any(${tx.array([...personIds], "TEXT")}::uuid[])
        ${hashes.length ? tx`or phone_hash = any(${tx.array(hashes, "TEXT")})` : tx``}`;
    const bannedHashes = new Set<string>();
    for (const row of banRows) {
      if (row.person_id) banned.add(row.person_id);
      if (row.phone_hash) bannedHashes.add(row.phone_hash);
    }
    for (const [pid, phSet] of allHashesByPerson) {
      for (const ph of phSet) {
        if (bannedHashes.has(ph)) {
          banned.add(pid);
          break;
        }
      }
    }

    try {
      const holdRows = await tx<{ person_id: string }[]>`
        select distinct h.person_id::text as person_id
        from platform.staff_safety_holds h
        where h.person_id = any(${tx.array([...personIds], "TEXT")}::uuid[])
          and (
            h.app_id is not null
            or exists (select 1 from platform.apps a where not (a.id = any(h.released_apps)))
          )`;
      for (const row of holdRows) safetyHeld.add(row.person_id);
    } catch (err) {
      if (!isOptionalTableError(err)) throw err;
    }

    try {
      const qRows = await tx<{ person_id: string }[]>`
        select distinct person_id
        from platform.person_safety_quarantine
        where person_id = any(${tx.array([...personIds], "TEXT")})
          and active = true`;
      for (const row of qRows) safetyHeld.add(row.person_id);
    } catch (err) {
      if (!isOptionalTableError(err)) throw err;
    }

    try {
      const carryRows = await tx<{ person_id: string }[]>`
        select distinct person_id::text as person_id
        from platform.report_safety_carryovers
        where person_id = any(${tx.array([...personIds], "TEXT")}::uuid[])`;
      for (const row of carryRows) safetyHeld.add(row.person_id);
    } catch (err) {
      if (!isOptionalTableError(err)) throw err;
    }

    try {
      const minorRows = await tx<{ person_id: string }[]>`
        select person_id::text as person_id
        from platform.person_minor_signals
        where person_id = any(${tx.array([...personIds], "TEXT")}::uuid[])`;
      for (const row of minorRows) minorSignals.add(row.person_id);
    } catch (err) {
      if (!isOptionalTableError(err)) throw err;
    }

    return { banned, safetyHeld, minorSignals };
  }

  private async buildPersonEvalContext(
    tx: SQL,
    personId: string,
    hints: { isAdult?: boolean; verifiedIdentity?: boolean; banned?: boolean; safetyHold?: boolean },
  ): Promise<{
    person: PersonInfoRow;
    standing: StandingRow | undefined;
    memberRecord: VouchMemberRecord;
    membersById: Map<string, VouchMemberRecord>;
    allVouches: VouchRecord[];
    activeVoucheesCount: number;
  } | null> {
    const [person] = await tx<PersonInfoRow[]>`
      select id::text as id, lowest_age, age_verified_at, phone_hash, created_at, deleted_at
      from platform.people
      where id = ${personId}::uuid and deleted_at is null`;
    if (!person) return null;

    const [standing] = await tx<StandingRow[]>`
      select person_id::text as person_id, vouch_code, is_seed_voucher, seed_allowance,
        clean_meetups, abuse_strikes, slashed_vouches, vouching_revoked, vouching_revoked_reason
      from platform.member_vouch_standing
      where person_id = ${personId}::uuid`;

    const vouchRows = await tx<VouchDbRow[]>`
      select id::text as id, voucher_person_id::text as voucher_person_id,
        vouchee_person_id::text as vouchee_person_id, vouchee_phone_hash,
        status, created_at, revoked_at, revoked_reason
      from platform.member_vouches
      where voucher_person_id = ${personId}::uuid
        or vouchee_person_id = ${personId}::uuid
        ${person.phone_hash ? tx`or (vouchee_person_id is null and vouchee_phone_hash = ${person.phone_hash})` : tx``}
      order by created_at asc, id asc`;

    const voucherIds = [...new Set([
      personId,
      ...vouchRows
        .filter(v => v.status === "active" && (v.vouchee_person_id === personId || (person.phone_hash && v.vouchee_phone_hash === person.phone_hash)))
        .map(v => v.voucher_person_id),
    ])];

    const voucherPeople = await tx<PersonInfoRow[]>`
      select id::text as id, lowest_age, age_verified_at, phone_hash, created_at, deleted_at
      from platform.people
      where id = any(${tx.array(voucherIds, "TEXT")}::uuid[]) and deleted_at is null`;
    const phoneHashesByPerson = new Map(voucherPeople.map(p => [p.id, p.phone_hash]));
    const { banned, safetyHeld, minorSignals } = await this.safetyFlagsForPeople(tx, voucherPeople.map(p => p.id), phoneHashesByPerson);

    const voucherStandings = await tx<StandingRow[]>`
      select person_id::text as person_id, vouch_code, is_seed_voucher, seed_allowance,
        clean_meetups, abuse_strikes, slashed_vouches, vouching_revoked, vouching_revoked_reason
      from platform.member_vouch_standing
      where person_id = any(${tx.array(voucherIds, "TEXT")}::uuid[])`;
    const standingByPerson = new Map(voucherStandings.map(s => [s.person_id, s]));

    const membersById = new Map<string, VouchMemberRecord>();
    for (const p of voucherPeople) {
      const st = standingByPerson.get(p.id);
      const isTarget = p.id === personId;
      const isAdult = !minorSignals.has(p.id) && (
        isTarget && hints.isAdult !== undefined
          ? hints.isAdult
          : (p.lowest_age !== null && canBeMatched(p.lowest_age))
      );
      const verifiedIdentity = isTarget && hints.verifiedIdentity !== undefined
        ? (hints.verifiedIdentity || p.age_verified_at !== null)
        : p.age_verified_at !== null;
      const isBanned = banned.has(p.id) || (isTarget && hints.banned === true);
      const isHeld = safetyHeld.has(p.id) || (isTarget && hints.safetyHold === true);
      membersById.set(p.id, {
        memberId: p.id,
        isAdult,
        verifiedIdentity,
        isSeedVoucher: st?.is_seed_voucher === true,
        ...(st?.seed_allowance !== null && st?.seed_allowance !== undefined ? { seedAllowance: st.seed_allowance } : {}),
        cleanMeetups: st?.clean_meetups ?? 0,
        banned: isBanned,
        safetyHold: isHeld,
        vouchingRevoked: st?.vouching_revoked === true,
        ...(st?.vouching_revoked_reason ? { vouchingRevokedReason: st.vouching_revoked_reason } : {}),
        abuseStrikesAsVoucher: st?.abuse_strikes ?? 0,
        slashedVouches: st?.slashed_vouches ?? 0,
        joinedAt: msOf(p.created_at),
      });
    }

    const memberRecord = membersById.get(personId)!;
    const allVouches: VouchRecord[] = vouchRows.map(v => {
      const isIncoming = v.vouchee_person_id === personId
        || (v.vouchee_person_id === null && !!person.phone_hash && v.vouchee_phone_hash === person.phone_hash);
      return {
        id: v.id,
        voucherId: v.voucher_person_id,
        voucheeId: isIncoming ? personId : (v.vouchee_person_id ?? `pending:${v.vouchee_phone_hash}`),
        createdAt: msOf(v.created_at),
        status: v.status,
        ...(v.revoked_at ? { revokedAt: msOf(v.revoked_at) } : {}),
        ...(v.revoked_reason ? { revokedReason: v.revoked_reason } : {}),
      };
    });
    const activeVoucheesCount = vouchRows.filter(v => v.voucher_person_id === personId && v.status === "active").length;
    return { person, standing, memberRecord, membersById, allVouches, activeVoucheesCount };
  }

  /** Ensure a member has a persistent short vouch code and return it. */
  async ensureVouchCode(personId: string, tx?: SQL): Promise<string> {
    const nowDate = new Date(this.now());
    return this.runInTx(tx, async t => {
      const row = await this.ensureStandingRow(t, personId, nowDate);
      return row.vouch_code!;
    });
  }

  /** Grant or update seed-voucher status & optional custom starting allowance for a person. */
  async grantSeedVoucher(
    input: { personId: string; allowance?: number; reason?: string; at?: number },
    tx?: SQL,
  ): Promise<{ personId: string; vouchCode: string; isSeedVoucher: true; seedAllowance: number | null }> {
    const nowMs = input.at ?? this.now();
    const nowDate = new Date(nowMs);
    const allowance = input.allowance === undefined ? null : Math.max(0, Math.min(1000, Math.floor(input.allowance)));
    const reason = input.reason ? clampReason(input.reason) : "seed_voucher_granted";
    return this.runInTx(tx, async t => {
      await t`select pg_advisory_xact_lock(hashtextextended(${`member-vouch:${input.personId}`}, 0))`;
      const base = await this.ensureStandingRow(t, input.personId, nowDate);
      await t`
        update platform.member_vouch_standing
        set is_seed_voucher = true,
            seed_allowance = ${allowance},
            vouching_revoked = false,
            vouching_revoked_reason = null,
            vouching_revoked_at = null,
            updated_at = ${nowDate}
        where person_id = ${input.personId}::uuid`;
      await t`
        insert into platform.member_vouch_ledger (id, person_id, event_kind, delta_vouches, ref_id, reason, created_at)
        values (${randomUUID()}::uuid, ${input.personId}::uuid, 'seed_grant', ${allowance ?? this.config().seedVoucherAllowance}, null, ${reason}, ${nowDate})`;
      return {
        personId: input.personId,
        vouchCode: base.vouch_code!,
        isSeedVoucher: true,
        seedAllowance: allowance,
      };
    });
  }

  /**
   * Credit clean completed meetup(s) toward earned vouch allowance (+1 per clean meetup, capped by mode config).
   * When `refId` is provided, duplicate calls for the same `(personId, refId)` are idempotent no-ops.
   */
  async recordCleanMeetup(
    input: { personId: string; count?: number; refId?: string; reason?: string; at?: number },
    tx?: SQL,
  ): Promise<{ credited: boolean; cleanMeetups: number }> {
    const count = Math.max(0, Math.floor(input.count ?? 1));
    if (count === 0) return { credited: false, cleanMeetups: 0 };
    const nowDate = new Date(input.at ?? this.now());
    const refId = input.refId ? clampReason(input.refId) : null;
    const reason = input.reason ? clampReason(input.reason) : "clean_meetup_completed";

    return this.runInTx(tx, async t => {
      await t`select pg_advisory_xact_lock(hashtextextended(${`member-vouch:${input.personId}`}, 0))`;
      await this.ensureStandingRow(t, input.personId, nowDate);
      if (refId !== null) {
        const inserted = await t<{ id: string }[]>`
          insert into platform.member_vouch_ledger (id, person_id, event_kind, delta_vouches, ref_id, reason, created_at)
          values (${randomUUID()}::uuid, ${input.personId}::uuid, 'clean_meetup_earned', ${count}, ${refId}, ${reason}, ${nowDate})
          on conflict (person_id, event_kind, ref_id) where ref_id is not null do nothing
          returning id::text as id`;
        if (!inserted.length) {
          const [cur] = await t<{ clean_meetups: number }[]>`
            select clean_meetups from platform.member_vouch_standing where person_id = ${input.personId}::uuid`;
          return { credited: false, cleanMeetups: cur?.clean_meetups ?? 0 };
        }
      } else {
        await t`
          insert into platform.member_vouch_ledger (id, person_id, event_kind, delta_vouches, ref_id, reason, created_at)
          values (${randomUUID()}::uuid, ${input.personId}::uuid, 'clean_meetup_earned', ${count}, null, ${reason}, ${nowDate})`;
      }
      const [updated] = await t<{ clean_meetups: number }[]>`
        update platform.member_vouch_standing
        set clean_meetups = clean_meetups + ${count}, updated_at = ${nowDate}
        where person_id = ${input.personId}::uuid
        returning clean_meetups`;
      return { credited: true, cleanMeetups: updated?.clean_meetups ?? count };
    });
  }

  /** Attach any pre-signup phone-hash vouches to a newly joined person. */
  async bindPendingVouchesForPerson(
    personId: string,
    phoneHash: string,
    at?: number,
    tx?: SQL,
  ): Promise<number> {
    if (!phoneHash || !/^[0-9a-f]{64}$/.test(phoneHash)) return 0;
    const nowDate = new Date(at ?? this.now());
    return this.runInTx(tx, async t => {
      await t`select pg_advisory_xact_lock(hashtextextended(${`member-vouch-bind:${personId}`}, 0))`;
      const pending = await t<{ id: string; voucher_person_id: string }[]>`
        select id::text as id, voucher_person_id::text as voucher_person_id
        from platform.member_vouches
        where vouchee_person_id is null
          and vouchee_phone_hash = ${phoneHash}
          and status = 'active'
        order by created_at asc, id asc
        for update`;
      let bound = 0;
      for (const row of pending) {
        if (row.voucher_person_id === personId) {
          await t`
            update platform.member_vouches
            set status = 'expired', revoked_at = ${nowDate}, revoked_reason = 'self_vouch_on_join', updated_at = ${nowDate}
            where id = ${row.id}::uuid`;
          continue;
        }
        const [dup] = await t<{ id: string }[]>`
          select id::text as id from platform.member_vouches
          where voucher_person_id = ${row.voucher_person_id}::uuid
            and vouchee_person_id = ${personId}::uuid
            and status = 'active'
          limit 1`;
        if (dup) {
          await t`
            update platform.member_vouches
            set status = 'expired', revoked_at = ${nowDate}, revoked_reason = 'duplicate_on_join', updated_at = ${nowDate}
            where id = ${row.id}::uuid`;
          continue;
        }
        await t`
          update platform.member_vouches
          set vouchee_person_id = ${personId}::uuid, updated_at = ${nowDate}
          where id = ${row.id}::uuid`;
        bound += 1;
      }
      return bound;
    });
  }

  /** Read a member's full live vouching status, allowance breakdown, active vouchees count, and short code. */
  async getStatusForPerson(
    input: {
      personId: string;
      isAdult?: boolean;
      verifiedIdentity?: boolean;
      banned?: boolean;
      safetyHold?: boolean;
      mode?: VouchingMode;
      at?: number;
    },
    tx?: SQL,
  ): Promise<PersonVouchStatus | null> {
    const mode = input.mode ?? this.activeMode() ?? RECOMMENDED_LAUNCH_VOUCHING_MODE;
    const nowDate = new Date(input.at ?? this.now());
    return this.runInTx(tx, async t => {
      const ctx = await this.buildPersonEvalContext(t, input.personId, input);
      if (!ctx) return null;
      const standing = ctx.standing?.vouch_code
        ? ctx.standing
        : await this.ensureStandingRow(t, input.personId, nowDate);
      const overrides = this.configOverrides?.[mode];
      const incoming = activeValidIncomingVouches(input.personId, ctx.allVouches, ctx.membersById);
      const access = evaluateMemberAccess(ctx.memberRecord, incoming, mode, overrides);
      const allowance = computeVouchAllowance(ctx.memberRecord, ctx.allVouches, ctx.membersById, mode, overrides);
      return {
        mode,
        vouchCode: standing.vouch_code!,
        access,
        allowance,
        activeVoucheesCount: ctx.activeVoucheesCount,
        cleanMeetups: ctx.memberRecord.cleanMeetups,
        abuseStrikes: ctx.memberRecord.abuseStrikesAsVoucher,
        vouchingRevoked: ctx.memberRecord.vouchingRevoked,
        isSeedVoucher: ctx.memberRecord.isSeedVoucher,
      };
    });
  }

  /** Issue a live vouch from one member to a target E.164 phone (existing or pre-signup), short code, or personId. */
  async issueVouch(
    input: {
      voucherPersonId: string;
      voucherE164?: string;
      target: LiveIssueVouchTarget;
      originAppId?: AppId;
      voucherIsAdult?: boolean;
      voucherVerifiedIdentity?: boolean;
      voucherBanned?: boolean;
      voucherSafetyHold?: boolean;
      mode?: VouchingMode;
      at?: number;
    },
    tx?: SQL,
  ): Promise<LiveIssueVouchResult> {
    const active = input.mode ?? this.activeMode();
    if (!active) {
      return { ok: false, error: "vouching_off", maxAllowance: this.config(RECOMMENDED_LAUNCH_VOUCHING_MODE).maxMemberAllowance };
    }
    const mode = active;
    const cfg = this.config(mode);
    const nowDate = new Date(input.at ?? this.now());

    return this.runInTx(tx, async t => {
      await t`select pg_advisory_xact_lock(hashtextextended(${`member-vouch:${input.voucherPersonId}`}, 0))`;
      const ctx = await this.buildPersonEvalContext(t, input.voucherPersonId, {
        isAdult: input.voucherIsAdult,
        verifiedIdentity: input.voucherVerifiedIdentity,
        banned: input.voucherBanned,
        safetyHold: input.voucherSafetyHold,
      });
      if (!ctx) return { ok: false, error: "voucher_not_found", maxAllowance: cfg.maxMemberAllowance };

      const voucher = ctx.memberRecord;
      const maxAllowance = voucher.isSeedVoucher ? cfg.maxSeedAllowance : cfg.maxMemberAllowance;

      // Reject blocked, underage, or revoked vouchers before any target lookup so they cannot
      // probe whether a vouch code, phone, or person exists.
      if (voucher.banned || voucher.safetyHold) return { ok: false, error: "voucher_blocked", maxAllowance };
      if (!voucher.isAdult) return { ok: false, error: "under_age", maxAllowance };
      if (voucher.vouchingRevoked) return { ok: false, error: "vouching_revoked", maxAllowance };

      let voucheePersonId: string | null = null;
      let voucheePhoneHash: string | null = null;

      if (input.target.kind === "phone") {
        const targetHash = this.phoneHash(input.target.e164);
        voucheePhoneHash = targetHash;
        if ((input.voucherE164 && input.voucherE164 === input.target.e164)
          || (ctx.person.phone_hash && ctx.person.phone_hash === targetHash)) {
          return { ok: false, error: "self_vouch", maxAllowance };
        }
        const [existingByPhone] = await t<PersonInfoRow[]>`
          select p.id::text as id, p.lowest_age, p.age_verified_at, p.phone_hash, p.created_at, p.deleted_at
          from platform.people p
          left join platform.phone_identities ph on ph.person_id = p.id and ph.hold is null
          where p.deleted_at is null and (ph.e164 = ${input.target.e164} or p.phone_hash = ${targetHash})
          order by p.created_at desc
          limit 1`;
        if (existingByPhone) {
          voucheePersonId = existingByPhone.id;
          if (voucheePersonId === input.voucherPersonId) {
            return { ok: false, error: "self_vouch", maxAllowance };
          }
        }
      } else if (input.target.kind === "code") {
        const normalized = normalizeVouchCode(input.target.code);
        if (!normalized) return { ok: false, error: "vouchee_not_found", maxAllowance };
        const [found] = await t<{ person_id: string; phone_hash: string | null }[]>`
          select s.person_id::text as person_id, p.phone_hash
          from platform.member_vouch_standing s
          join platform.people p on p.id = s.person_id and p.deleted_at is null
          where s.vouch_code = ${normalized}
          limit 1`;
        if (!found) return { ok: false, error: "vouchee_not_found", maxAllowance };
        voucheePersonId = found.person_id;
        voucheePhoneHash = found.phone_hash;
        if (voucheePersonId === input.voucherPersonId) {
          return { ok: false, error: "self_vouch", maxAllowance };
        }
      } else {
        if (input.target.personId === input.voucherPersonId) {
          return { ok: false, error: "self_vouch", maxAllowance };
        }
        if (!UUID_RE.test(input.target.personId)) {
          return { ok: false, error: "vouchee_not_found", maxAllowance };
        }
        const [found] = await t<{ id: string; phone_hash: string | null }[]>`
          select id::text as id, phone_hash from platform.people
          where id = ${input.target.personId}::uuid and deleted_at is null`;
        if (!found) return { ok: false, error: "vouchee_not_found", maxAllowance };
        voucheePersonId = found.id;
        voucheePhoneHash = found.phone_hash;
      }

      // Check target safety & age if target is known or banned by phone hash
      if (voucheePersonId) {
        const [vp] = await t<PersonInfoRow[]>`
          select id::text as id, lowest_age, age_verified_at, phone_hash, created_at, deleted_at
          from platform.people where id = ${voucheePersonId}::uuid and deleted_at is null`;
        if (!vp) return { ok: false, error: "vouchee_not_found", maxAllowance };
        const candidateTargetHashes = [vp.phone_hash, voucheePhoneHash].filter((h): h is string => !!h);
        const targetHashes = new Map<string, readonly string[]>([[vp.id, candidateTargetHashes]]);
        const targetSafety = await this.safetyFlagsForPeople(t, [vp.id], targetHashes);
        if (targetSafety.banned.has(vp.id) || targetSafety.safetyHeld.has(vp.id)) {
          return { ok: false, error: "vouchee_blocked", maxAllowance };
        }
        const [targetStanding] = await t<{ vouching_revoked: boolean }[]>`
          select vouching_revoked from platform.member_vouch_standing
          where person_id = ${vp.id}::uuid`;
        if (targetStanding?.vouching_revoked) {
          return { ok: false, error: "vouchee_blocked", maxAllowance };
        }
        if (targetSafety.minorSignals.has(vp.id) || (vp.lowest_age !== null && !canBeMatched(vp.lowest_age))) {
          return { ok: false, error: "under_age", maxAllowance };
        }
      } else if (voucheePhoneHash) {
        const [phoneBan] = await t<{ id: string }[]>`
          select id from platform.bans where phone_hash = ${voucheePhoneHash} limit 1`;
        if (phoneBan) return { ok: false, error: "vouchee_blocked", maxAllowance };
      }

      // Check duplicate active vouch before consuming allowance
      const [dup] = await t<{ id: string }[]>`
        select id::text as id from platform.member_vouches
        where voucher_person_id = ${input.voucherPersonId}::uuid
          and status = 'active'
          and (
            ${voucheePersonId ? t`vouchee_person_id = ${voucheePersonId}::uuid` : t`false`}
            ${voucheePhoneHash ? t`or vouchee_phone_hash = ${voucheePhoneHash}` : t``}
          )
        limit 1`;
      if (dup) return { ok: false, error: "duplicate_vouch", maxAllowance };

      const allowance = computeVouchAllowance(
        voucher,
        ctx.allVouches,
        ctx.membersById,
        mode,
        this.configOverrides?.[mode],
      );
      if (!allowance.eligibleToVouch) {
        return {
          ok: false,
          error: "voucher_not_eligible",
          ineligibleReason: allowance.ineligibleReason,
          maxAllowance,
        };
      }
      if (allowance.remaining < 1) {
        return { ok: false, error: "no_allowance_remaining", maxAllowance };
      }

      await this.ensureStandingRow(t, input.voucherPersonId, nowDate);
      const vouchId = randomUUID();
      await t`
        insert into platform.member_vouches
          (id, voucher_person_id, vouchee_person_id, vouchee_phone_hash, origin_app_id, status, created_at, updated_at)
        values
          (${vouchId}::uuid, ${input.voucherPersonId}::uuid, ${voucheePersonId}::uuid, ${voucheePhoneHash},
           ${input.originAppId ?? null}, 'active', ${nowDate}, ${nowDate})`;
      await t`
        insert into platform.member_vouch_ledger
          (id, person_id, event_kind, delta_vouches, ref_id, reason, created_at)
        values
          (${randomUUID()}::uuid, ${input.voucherPersonId}::uuid, 'vouch_issued', -1, ${`vouch:${vouchId}`},
           ${input.originAppId ? `issued:${input.originAppId}` : "issued"}, ${nowDate})`;

      return {
        ok: true,
        vouchId,
        voucheePersonId,
        preSignup: voucheePersonId === null,
        allowanceRemaining: allowance.remaining - 1,
        maxAllowance,
      };
    });
  }

  /**
   * Revoke vouches for confirmed abuse:
   *  - Suspends the abusive vouchee's vouching privileges
   *  - Revokes all active incoming vouches to the vouchee (`status='revoked_abuse'`)
   *  - Slashes each responsible voucher's allowance (idempotently via ledger ref_id) and suspends
   *    vouching privileges once `abuseSuspensionThreshold` is reached
   *  - Optionally cascades revocation to any active outgoing vouches issued by the abusive member
   */
  async revokeForAbuse(
    input: {
      voucheePersonId: string;
      reason: string;
      mode?: VouchingMode;
      cascadeOutgoing?: boolean;
      at?: number;
    },
    tx?: SQL,
  ): Promise<AbuseRevocationReport> {
    const mode = input.mode ?? this.activeMode() ?? RECOMMENDED_LAUNCH_VOUCHING_MODE;
    const cfg = this.config(mode);
    const nowDate = new Date(input.at ?? this.now());
    const safeReason = clampReason(input.reason || "confirmed_abuse");

    return this.runInTx(tx, async t => {
      const [vouchee] = await t<{ id: string; phone_hash: string | null }[]>`
        select id::text as id, phone_hash from platform.people where id = ${input.voucheePersonId}::uuid`;

      const voucheeHashSet = new Set<string>();
      if (vouchee?.phone_hash) voucheeHashSet.add(vouchee.phone_hash);
      try {
        const phoneRows = await t<{ e164: string }[]>`
          select e164 from platform.phone_identities where person_id = ${input.voucheePersonId}::uuid`;
        for (const r of phoneRows) {
          if (r.e164) voucheeHashSet.add(this.phoneHash(r.e164));
        }
      } catch (err) {
        if (!isOptionalTableError(err)) throw err;
      }
      const voucheeHashes = [...voucheeHashSet];

      const incoming = await t<{ id: string; voucher_person_id: string }[]>`
        select id::text as id, voucher_person_id::text as voucher_person_id
        from platform.member_vouches
        where status = 'active'
          and (
            vouchee_person_id = ${input.voucheePersonId}::uuid
            ${voucheeHashes.length ? t`or (vouchee_person_id is null and vouchee_phone_hash = any(${t.array(voucheeHashes, "TEXT")}))` : t``}
          )
        order by created_at asc, id asc`;

      const lockedSet = new Set<string>([input.voucheePersonId, ...incoming.map(r => r.voucher_person_id)]);
      for (const pid of [...lockedSet].sort()) {
        await t`select pg_advisory_xact_lock(hashtextextended(${`member-vouch:${pid}`}, 0))`;
      }

      if (vouchee) {
        await this.ensureStandingRow(t, input.voucheePersonId, nowDate);
        await t`
          update platform.member_vouch_standing
          set is_seed_voucher = false,
              seed_allowance = null,
              vouching_revoked = true,
              vouching_revoked_reason = ${safeReason},
              vouching_revoked_at = coalesce(vouching_revoked_at, ${nowDate}),
              updated_at = ${nowDate}
          where person_id = ${input.voucheePersonId}::uuid`;
      }

      const revokedIncomingVouchIds: string[] = [];
      const revokedOutgoingVouchIds: string[] = [];
      const penalizedVouchers = new Set<string>();
      const suspendedVouchers = new Set<string>();

      // Re-select under lock to ensure exact state, and acquire advisory locks for any
      // voucher that inserted a vouch concurrently between the initial read and FOR UPDATE.
      const lockedIncoming = await t<{ id: string; voucher_person_id: string }[]>`
        select id::text as id, voucher_person_id::text as voucher_person_id
        from platform.member_vouches
        where status = 'active'
          and (
            vouchee_person_id = ${input.voucheePersonId}::uuid
            ${voucheeHashes.length ? t`or (vouchee_person_id is null and vouchee_phone_hash = any(${t.array(voucheeHashes, "TEXT")}))` : t``}
          )
        order by created_at asc, id asc
        for update`;

      const missingLockIds = [...new Set(lockedIncoming.map(r => r.voucher_person_id).filter(pid => !lockedSet.has(pid)))].sort();
      for (const pid of missingLockIds) {
        await t`select pg_advisory_xact_lock(hashtextextended(${`member-vouch:${pid}`}, 0))`;
        lockedSet.add(pid);
      }

      for (const v of lockedIncoming) {
        await t`
          update platform.member_vouches
          set status = 'revoked_abuse',
              revoked_at = ${nowDate},
              revoked_reason = ${safeReason},
              updated_at = ${nowDate}
          where id = ${v.id}::uuid`;
        revokedIncomingVouchIds.push(v.id);

        await this.ensureStandingRow(t, v.voucher_person_id, nowDate);
        const insertedSlash = await t<{ id: string }[]>`
          insert into platform.member_vouch_ledger
            (id, person_id, event_kind, delta_vouches, ref_id, reason, created_at)
          values
            (${randomUUID()}::uuid, ${v.voucher_person_id}::uuid, 'abuse_slash', ${-cfg.abusePenaltyVouches},
             ${`vouch:${v.id}`}, ${safeReason}, ${nowDate})
          on conflict (person_id, event_kind, ref_id) where ref_id is not null do nothing
          returning id::text as id`;
        if (insertedSlash.length) {
          penalizedVouchers.add(v.voucher_person_id);
          const [updated] = await t<{ abuse_strikes: number; vouching_revoked: boolean }[]>`
            update platform.member_vouch_standing
            set abuse_strikes = abuse_strikes + 1,
                slashed_vouches = slashed_vouches + ${cfg.abusePenaltyVouches},
                updated_at = ${nowDate}
            where person_id = ${v.voucher_person_id}::uuid
            returning abuse_strikes, vouching_revoked`;
          if (updated && updated.abuse_strikes >= cfg.abuseSuspensionThreshold) {
            await t`
              update platform.member_vouch_standing
              set is_seed_voucher = false,
                  seed_allowance = null,
                  vouching_revoked = true,
                  vouching_revoked_reason = 'abuse_threshold_exceeded',
                  vouching_revoked_at = coalesce(vouching_revoked_at, ${nowDate}),
                  updated_at = ${nowDate}
              where person_id = ${v.voucher_person_id}::uuid`;
            await t`
              insert into platform.member_vouch_ledger
                (id, person_id, event_kind, delta_vouches, ref_id, reason, created_at)
              values
                (${randomUUID()}::uuid, ${v.voucher_person_id}::uuid, 'vouching_suspended', 0,
                 ${`suspend:${v.id}`}, 'abuse_threshold_exceeded', ${nowDate})
              on conflict (person_id, event_kind, ref_id) where ref_id is not null do nothing`;
            suspendedVouchers.add(v.voucher_person_id);
          }
        }
      }

      if (input.cascadeOutgoing ?? true) {
        const cascadeReason = clampReason(`voucher_abuse:${safeReason}`);
        const outgoing = await t<{ id: string }[]>`
          update platform.member_vouches
          set status = 'revoked_abuse',
              revoked_at = ${nowDate},
              revoked_reason = ${cascadeReason},
              updated_at = ${nowDate}
          where voucher_person_id = ${input.voucheePersonId}::uuid
            and status = 'active'
          returning id::text as id`;
        for (const row of outgoing) revokedOutgoingVouchIds.push(row.id);
      }

      return {
        voucheeId: input.voucheePersonId,
        reason: safeReason,
        revokedIncomingVouchIds,
        revokedOutgoingVouchIds,
        penalizedVoucherIds: [...penalizedVouchers].sort(),
        suspendedVoucherIds: [...suspendedVouchers].sort(),
      };
    });
  }

  /** Clean up vouch code and active vouches when a person erases their account. */
  async erasePerson(personId: string, at?: number, tx?: SQL): Promise<void> {
    const nowDate = new Date(at ?? this.now());
    try {
      await this.runInTx(tx, async t => {
        const hashSet = new Set<string>();
        const [personRow] = await t<{ phone_hash: string | null }[]>`
          select phone_hash from platform.people where id = ${personId}::uuid`;
        if (personRow?.phone_hash) hashSet.add(personRow.phone_hash);
        try {
          const phoneRows = await t<{ e164: string }[]>`
            select e164 from platform.phone_identities where person_id = ${personId}::uuid`;
          for (const r of phoneRows) {
            if (r.e164) hashSet.add(this.phoneHash(r.e164));
          }
        } catch (err) {
          if (!isOptionalTableError(err)) throw err;
        }
        const hashes = [...hashSet];

        await t`
          update platform.member_vouch_standing
          set vouch_code = null, updated_at = ${nowDate}
          where person_id = ${personId}::uuid`;
        await t`
          update platform.member_vouches
          set status = 'expired', revoked_at = ${nowDate}, revoked_reason = 'account_erased', updated_at = ${nowDate}
          where status = 'active'
            and (
              voucher_person_id = ${personId}::uuid
              or vouchee_person_id = ${personId}::uuid
              ${hashes.length ? t`or (vouchee_person_id is null and vouchee_phone_hash = any(${t.array(hashes, "TEXT")}))` : t``}
            )`;
      });
    } catch (err) {
      if (!isOptionalTableError(err)) throw err;
    }
  }

  /**
   * Batch-evaluate vouching access and `vouched_for` edges for every member in a runtime snapshot.
   * Executes inside the runtime's app-scoped transaction (compatible with FORCE RLS under `network_service`).
   */
  async evaluateSnapshotAccess(
    tx: SQL,
    app: AppId,
    snapshot: WorldSnapshot,
    modeOverride?: VouchingMode,
  ): Promise<SnapshotVouchEvaluation | null> {
    const mode = modeOverride ?? this.activeMode();
    if (!mode) return null;
    const accessByMember = new Map<MemberId, MemberVouchAccess>();
    const vouchedForEdges: Edge[] = [];
    if (!snapshot.members.length) return { mode, accessByMember, vouchedForEdges };

    const memberIds = snapshot.members.map(m => m.id);
    const verifiedFacetByMember = new Map<MemberId, { agePass: boolean; ageFail: boolean; livenessPass: boolean }>();
    for (const f of snapshot.facets) {
      if (!f.confirmedByMember) continue;
      const entry = verifiedFacetByMember.get(f.memberId) ?? { agePass: false, ageFail: false, livenessPass: false };
      for (const tag of f.tags) {
        if (tag === "verify:age:pass") entry.agePass = true;
        else if (tag === "verify:age:fail") entry.ageFail = true;
        else if (tag === "verify:liveness:pass") entry.livenessPass = true;
      }
      verifiedFacetByMember.set(f.memberId, entry);
    }

    let memberPeople: { id: string; person_id: string | null; phone_hash: string | null; age_verified_at: Date | string | null }[];
    try {
      memberPeople = await tx<{ id: string; person_id: string | null; phone_hash: string | null; age_verified_at: Date | string | null }[]>`
        select m.id, m.person_id::text as person_id, p.phone_hash, p.age_verified_at
        from network.members m
        left join platform.people p on p.id = m.person_id and p.deleted_at is null
        where m.app_id = ${app} and m.id = any(${tx.array(memberIds, "TEXT")})`;
    } catch (err) {
      if (isOptionalTableError(err)) return { mode, accessByMember, vouchedForEdges };
      throw err;
    }

    const personByMember = new Map<MemberId, string>();
    const memberByPerson = new Map<string, MemberId>();
    const phoneHashByPerson = new Map<string, string | null>();
    const personByPhoneHash = new Map<string, string>();
    const ageVerifiedPeople = new Set<string>();
    for (const row of memberPeople) {
      if (!row.person_id) continue;
      personByMember.set(row.id, row.person_id);
      if (!memberByPerson.has(row.person_id)) memberByPerson.set(row.person_id, row.id);
      phoneHashByPerson.set(row.person_id, row.phone_hash);
      if (row.phone_hash) personByPhoneHash.set(row.phone_hash, row.person_id);
      if (row.age_verified_at) ageVerifiedPeople.add(row.person_id);
    }

    const personIds = [...new Set(personByMember.values())];
    const phoneHashes = [...new Set([...phoneHashByPerson.values()].filter((h): h is string => !!h))];
    let vouchRows: VouchDbRow[] = [];
    if (personIds.length) {
      try {
        vouchRows = await tx<VouchDbRow[]>`
          select id::text as id, voucher_person_id::text as voucher_person_id,
            vouchee_person_id::text as vouchee_person_id, vouchee_phone_hash,
            status, created_at, revoked_at, revoked_reason
          from platform.member_vouches
          where status = 'active'
            and (
              vouchee_person_id = any(${tx.array(personIds, "TEXT")}::uuid[])
              ${phoneHashes.length ? tx`or (vouchee_person_id is null and vouchee_phone_hash = any(${tx.array(phoneHashes, "TEXT")}))` : tx``}
            )
          order by created_at asc, id asc`;
      } catch (err) {
        if (isOptionalTableError(err)) return { mode, accessByMember, vouchedForEdges };
        throw err;
      }
    }

    const extraVoucherIds = [...new Set(vouchRows.map(v => v.voucher_person_id).filter(pid => !phoneHashByPerson.has(pid)))];
    const extraVoucherPeople = extraVoucherIds.length
      ? await tx<PersonInfoRow[]>`
          select id::text as id, lowest_age, age_verified_at, phone_hash, created_at, deleted_at
          from platform.people
          where id = any(${tx.array(extraVoucherIds, "TEXT")}::uuid[]) and deleted_at is null`
      : [];
    const activeExtraVouchers = new Set(extraVoucherPeople.map(p => p.id));
    const allPhoneHashes = new Map(phoneHashByPerson);
    for (const p of extraVoucherPeople) allPhoneHashes.set(p.id, p.phone_hash);

    const allPersonIds = [...new Set([...personIds, ...activeExtraVouchers])];
    let standingRows: StandingRow[] = [];
    if (allPersonIds.length) {
      try {
        standingRows = await tx<StandingRow[]>`
          select person_id::text as person_id, vouch_code, is_seed_voucher, seed_allowance,
            clean_meetups, abuse_strikes, slashed_vouches, vouching_revoked, vouching_revoked_reason
          from platform.member_vouch_standing
          where person_id = any(${tx.array(allPersonIds, "TEXT")}::uuid[])`;
      } catch (err) {
        if (isOptionalTableError(err)) return { mode, accessByMember, vouchedForEdges };
        throw err;
      }
    }
    const safety = await this.safetyFlagsForPeople(tx, allPersonIds, allPhoneHashes);
    const standingByPerson = new Map(standingRows.map(s => [s.person_id, s]));

    const membersByPersonId = new Map<string, VouchMemberRecord>();
    for (const m of snapshot.members) {
      const mExt = m as WorldSnapshot["members"][number] & {
        accountStatus?: string;
        minorSignalAt?: number;
        ageCheckPassed?: boolean;
        ageCheckFailed?: boolean;
      };
      const pid = personByMember.get(m.id);
      const st = pid ? standingByPerson.get(pid) : undefined;
      const vf = verifiedFacetByMember.get(m.id);
      const verifiedIdentity = Boolean(
        (pid && ageVerifiedPeople.has(pid))
        || (vf && vf.agePass && !vf.ageFail)
        || (mExt.ageCheckPassed === true && mExt.ageCheckFailed !== true),
      );
      const isAdult = canBeMatched(m.age) && !mExt.minorSignalAt && !(pid && safety.minorSignals.has(pid));
      const isBanned = Boolean(pid && safety.banned.has(pid));
      const isSafetyHold = Boolean((pid && safety.safetyHeld.has(pid)) || mExt.accountStatus === "restricted");
      const rec: VouchMemberRecord = {
        memberId: pid ?? m.id,
        isAdult,
        verifiedIdentity,
        isSeedVoucher: st?.is_seed_voucher === true,
        ...(st?.seed_allowance !== null && st?.seed_allowance !== undefined ? { seedAllowance: st.seed_allowance } : {}),
        cleanMeetups: st?.clean_meetups ?? 0,
        banned: isBanned,
        safetyHold: isSafetyHold,
        vouchingRevoked: st?.vouching_revoked === true,
        ...(st?.vouching_revoked_reason ? { vouchingRevokedReason: st.vouching_revoked_reason } : {}),
        abuseStrikesAsVoucher: st?.abuse_strikes ?? 0,
        slashedVouches: st?.slashed_vouches ?? 0,
        joinedAt: m.joinedAt,
      };
      if (pid) membersByPersonId.set(pid, rec);
    }
    for (const p of extraVoucherPeople) {
      if (membersByPersonId.has(p.id)) continue;
      const st = standingByPerson.get(p.id);
      membersByPersonId.set(p.id, {
        memberId: p.id,
        isAdult: p.lowest_age !== null && canBeMatched(p.lowest_age) && !safety.minorSignals.has(p.id),
        verifiedIdentity: p.age_verified_at !== null,
        isSeedVoucher: st?.is_seed_voucher === true,
        ...(st?.seed_allowance !== null && st?.seed_allowance !== undefined ? { seedAllowance: st.seed_allowance } : {}),
        cleanMeetups: st?.clean_meetups ?? 0,
        banned: safety.banned.has(p.id),
        safetyHold: safety.safetyHeld.has(p.id),
        vouchingRevoked: st?.vouching_revoked === true,
        ...(st?.vouching_revoked_reason ? { vouchingRevokedReason: st.vouching_revoked_reason } : {}),
        abuseStrikesAsVoucher: st?.abuse_strikes ?? 0,
        slashedVouches: st?.slashed_vouches ?? 0,
        joinedAt: msOf(p.created_at),
      });
    }

    const normalizedVouches: VouchRecord[] = [];
    for (const v of vouchRows) {
      const targetPid = v.vouchee_person_id ?? (v.vouchee_phone_hash ? personByPhoneHash.get(v.vouchee_phone_hash) ?? null : null);
      if (!targetPid) continue;
      if (v.voucher_person_id === targetPid) continue;
      normalizedVouches.push({
        id: v.id,
        voucherId: v.voucher_person_id,
        voucheeId: targetPid,
        createdAt: msOf(v.created_at),
        status: v.status,
      });
    }

    const overrides = this.configOverrides?.[mode];
    const seenEdges = new Set<string>();
    for (const m of snapshot.members) {
      const mExt = m as WorldSnapshot["members"][number] & {
        accountStatus?: string;
        minorSignalAt?: number;
        ageCheckPassed?: boolean;
        ageCheckFailed?: boolean;
      };
      const pid = personByMember.get(m.id);
      const vf = verifiedFacetByMember.get(m.id);
      const rec: VouchMemberRecord = (pid ? membersByPersonId.get(pid) : undefined) ?? {
        memberId: m.id,
        isAdult: canBeMatched(m.age) && !mExt.minorSignalAt,
        verifiedIdentity: Boolean((vf && vf.agePass && !vf.ageFail) || (mExt.ageCheckPassed === true && mExt.ageCheckFailed !== true)),
        isSeedVoucher: false,
        cleanMeetups: 0,
        banned: false,
        safetyHold: mExt.accountStatus === "restricted",
        vouchingRevoked: false,
        abuseStrikesAsVoucher: 0,
        slashedVouches: 0,
        joinedAt: m.joinedAt,
      };
      const validIncoming = pid ? activeValidIncomingVouches(pid, normalizedVouches, membersByPersonId) : [];
      const evalAccess = evaluateMemberAccess(rec, validIncoming, mode, overrides);
      accessByMember.set(m.id, { ...evalAccess, memberId: m.id });

      if (pid) {
        for (const v of validIncoming) {
          const voucherMemberId = memberByPerson.get(v.voucherId);
          if (!voucherMemberId || voucherMemberId === m.id) continue;
          const edgeKey = `${voucherMemberId}|${m.id}`;
          if (seenEdges.has(edgeKey)) continue;
          seenEdges.add(edgeKey);
          vouchedForEdges.push({
            from: voucherMemberId,
            to: m.id,
            type: "vouched_for",
            strength: 0.85,
            explicit: true,
            createdAt: v.createdAt,
          });
        }
      }
    }

    return { mode, accessByMember, vouchedForEdges };
  }

  /** Aggregate zero-PII vouching telemetry for staff/health endpoints. */
  async cohortStats(tx?: SQL): Promise<VouchCohortStats> {
    const mode = this.mode;
    const base: VouchCohortStats = {
      mode,
      enabled: mode !== "off",
      recommendedLaunchMode: RECOMMENDED_LAUNCH_VOUCHING_MODE,
      seedVouchers: 0,
      activeVouches: 0,
      pendingPreSignupVouches: 0,
      revokedAbuseVouches: 0,
      suspendedVouchers: 0,
    };
    try {
      return await this.runInTx(tx, async t => {
        const [st] = await t<{ seeds: number; suspended: number }[]>`
          select
            count(*) filter (where is_seed_voucher)::int as seeds,
            count(*) filter (where vouching_revoked)::int as suspended
          from platform.member_vouch_standing`;
        const [vc] = await t<{ active: number; pending: number; revoked_abuse: number }[]>`
          select
            count(*) filter (where status = 'active')::int as active,
            count(*) filter (where status = 'active' and vouchee_person_id is null)::int as pending,
            count(*) filter (where status = 'revoked_abuse')::int as revoked_abuse
          from platform.member_vouches`;
        return {
          ...base,
          seedVouchers: st?.seeds ?? 0,
          suspendedVouchers: st?.suspended ?? 0,
          activeVouches: vc?.active ?? 0,
          pendingPreSignupVouches: vc?.pending ?? 0,
          revokedAbuseVouches: vc?.revoked_abuse ?? 0,
        };
      });
    } catch (err) {
      if (isOptionalTableError(err)) return base;
      this.log?.(`[vouching] cohortStats error: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }
}
