import { createHash, randomUUID } from "node:crypto";
import { canBeMatched, fold, isSensitiveTerm, type AppId } from "@thenetwork/core";
import {
  batchPastRetention,
  suggestionPastRetention,
  suggestionRetentionCutoff,
} from "../../core/src/generated/platformRetention.ts";
import {
  observedTimeAllowed,
  storedReviewReplays,
  type StoredReview,
} from "../../core/src/generated/profileSuggestionReview.ts";
import {
  cleanupCoversGrant,
  collectionReceiptHasRoom,
  collectionRevisionIsOriginal,
  initial as initialSource,
  ownerCleanupUsesReceipt,
  sourceUseAllowed,
  step as stepSource,
  suggestionCleanupAction,
} from "../../core/src/generated/profileSuggestionSource.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  NETWORK_COLLECTION_MAX_WINDOW_MS,
  networkCollectionDeadline,
  parseNetworkCollectionCommand,
} from "../../core/src/svc/learning-collection-command.ts";
import {
  parseProfileReviewDisconnectProof,
  parseProfileReviewDisconnectRequest,
  type ProfileReviewDisconnectProof,
  type ProfileReviewDisconnectRequest,
} from "../../core/src/svc/profile-review-disconnect.ts";
import {
  parseProfileReviewWithdrawalProof,
  parseProfileReviewWithdrawalRequest,
  type ProfileReviewWithdrawalProof,
  type ProfileReviewWithdrawalRequest,
} from "../../core/src/svc/profile-review-withdrawal.ts";
import { isAppId } from "../../platform/src/apps.ts";
import { personLedgerOptedOut } from "./consent-ledger-read.ts";
import { effectiveAgesOf } from "./snapshot.ts";

export interface SuggestionOwner { userId: string; organizationId: string; personId: string; app: AppId; chatId: string }
export interface SourceSuggestion {
  connectionId: string; source: "gmail" | "google_calendar"; observedAt: number;
  kind: "interest" | "goal" | "availability_pattern"; value: string; tags: string[];
  confidence: number;
  scope: "agent_private" | "matchable";
}
export interface SuggestionReviewBatch {
  id: string; revision: number; status: "pending"; personId: string; app: AppId; chatId: string; expiresAt: number;
  windowStart: number; windowEnd: number; timezone: string; retainOnDisconnect: boolean;
  allowedKinds: SourceSuggestion["kind"][];
  suggestions: (Omit<SourceSuggestion, "connectionId"> & { id: string })[];
}
export interface SuggestionDecision { suggestionId: string; action: "accept" | "reject"; editedValue?: string; scope?: "agent_private" | "matchable" }
export type SuggestionDecisionResult = { kind: "denied" } | { kind: "preview"; batch: SuggestionReviewBatch } | { kind: "saved"; accepted: string[]; rejected: string[] };
export interface SuggestionSourceConsent {
  connectionId: string; source: SourceSuggestion["source"]; windowStart: number; windowEnd: number; timezone: string;
  allowedKinds: SourceSuggestion["kind"][]; retainOnDisconnect: boolean;
}
interface SourceGrant { issuedAt: number }
export type SuggestionAuthorization = (owner: SuggestionOwner, consent: SuggestionSourceConsent, tx: SQL) => Promise<SourceGrant | false>;
export interface SuggestionProposal {
  windowStart: number; windowEnd: number; timezone: string; expiresAt: number; retainOnDisconnect: boolean;
  allowedKinds: SourceSuggestion["kind"][]; suggestions: SourceSuggestion[];
}
export interface SuggestionCollectionClaim { batchId: string; turnId: string; requestSha256: string; commandSha256?: string }
export interface SuggestionReviewClaim { turnId: string; requestSha256: string }
export type StoredReviewResult = SuggestionDecisionResult | { kind: "deleted" };
type CleanupCounts = { pending: number; retainedAccepted: number; linkedFacts: number };

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const ALLOWED_KINDS = new Set<SourceSuggestion["kind"]>(["interest", "goal", "availability_pattern"]);
const ALLOWED_SOURCES = new Set<SourceSuggestion["source"]>(["gmail", "google_calendar"]);
const ALLOWED_SCOPES = new Set<SourceSuggestion["scope"]>(["agent_private", "matchable"]);

const reviewReceiptKey = (batchId: string) => `profile-review:${batchId}`;
const sensitive = (s: string) => (fold(s).match(/\p{L}+/gu) ?? []).some(isSensitiveTerm);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

const validEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

const isUuid = (v: unknown): v is string =>
  typeof v === "string" && UUID_RE.test(v);

const isSha256 = (v: unknown): v is string =>
  typeof v === "string" && SHA256_RE.test(v);

const validId = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v);

function validTimezone(v: unknown): v is string {
  if (!validId(v, 100) || v !== v.trim()) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

function validTurnId(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const match = /^msg:(blooio|twilio):(.+)$/su.exec(v);
  if (!match) return false;
  return validId(match[2], 512);
}

const valueOK = (s: unknown): s is string => typeof s === "string" && s.trim().length >= 2 && s.length <= 400
  && !/[\u0000-\u001f\u007f]/u.test(s)
  && !/(?:https?:\/\/|\b[^\s@]+@[^\s@]+\.[^\s@]+|\+?\d[\d ().-]{7,}\d)/u.test(s)
  && !sensitive(s);

function readPlainObject(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(value);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return undefined;
  }
}

function readPlainDataRecord(value: unknown, expectedKeys: string): Record<string, unknown> | undefined {
  const out = readPlainObject(value);
  if (!out) return undefined;
  return Object.keys(out).sort().join() === expectedKeys ? out : undefined;
}

function readPlainArray(value: unknown): unknown[] | undefined {
  try {
    if (!Array.isArray(value)) return undefined;
    if (Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const len = value.length;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== len + 1 || keys[len] !== "length") return undefined;
    const out: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const key = keys[i];
      if (key !== String(i)) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
      out.push(descriptor.value);
    }
    return out;
  } catch {
    return undefined;
  }
}

function parseOwner(value: unknown): SuggestionOwner | undefined {
  const rec = readPlainDataRecord(value, "app,chatId,organizationId,personId,userId");
  if (!rec) return undefined;
  const { userId, organizationId, personId, app, chatId } = rec;
  if (
    !isAppId(app) ||
    !isUuid(personId) ||
    !validId(userId, 256) ||
    !validId(organizationId, 256) ||
    !validId(chatId, 256)
  ) {
    return undefined;
  }
  return { userId, organizationId, personId, app, chatId };
}

function parseAllowedKinds(value: unknown): SourceSuggestion["kind"][] | undefined {
  const arr = readPlainArray(value);
  if (!arr || arr.length < 1 || arr.length > 3) return undefined;
  const out: SourceSuggestion["kind"][] = [];
  for (const item of arr) {
    if (typeof item !== "string" || !ALLOWED_KINDS.has(item as SourceSuggestion["kind"])) return undefined;
    if (out.includes(item as SourceSuggestion["kind"])) return undefined;
    out.push(item as SourceSuggestion["kind"]);
  }
  return out;
}

function parseProposal(value: unknown): SuggestionProposal | undefined {
  const rec = readPlainDataRecord(
    value,
    "allowedKinds,expiresAt,retainOnDisconnect,suggestions,timezone,windowEnd,windowStart",
  );
  if (!rec) return undefined;
  const { windowStart, windowEnd, timezone, expiresAt, retainOnDisconnect } = rec;
  if (
    !validEpochMs(windowStart) ||
    !validEpochMs(windowEnd) ||
    !validEpochMs(expiresAt) ||
    windowStart >= windowEnd ||
    windowEnd - windowStart > NETWORK_COLLECTION_MAX_WINDOW_MS ||
    typeof retainOnDisconnect !== "boolean" ||
    !validTimezone(timezone)
  ) {
    return undefined;
  }
  const allowedKinds = parseAllowedKinds(rec.allowedKinds);
  const rawSuggestions = readPlainArray(rec.suggestions);
  if (!allowedKinds || !rawSuggestions || rawSuggestions.length < 1 || rawSuggestions.length > 10) return undefined;
  const suggestions: SourceSuggestion[] = [];
  for (const rawItem of rawSuggestions) {
    const item = readPlainDataRecord(
      rawItem,
      "confidence,connectionId,kind,observedAt,scope,source,tags,value",
    );
    if (!item) return undefined;
    const { connectionId, source, observedAt, kind, value, confidence, scope } = item;
    const rawTags = readPlainArray(item.tags);
    if (
      !validId(connectionId, 200) ||
      typeof source !== "string" ||
      !ALLOWED_SOURCES.has(source as SourceSuggestion["source"]) ||
      !validEpochMs(observedAt) ||
      observedAt < windowStart ||
      observedAt >= windowEnd ||
      typeof kind !== "string" ||
      !allowedKinds.includes(kind as SourceSuggestion["kind"]) ||
      typeof scope !== "string" ||
      !ALLOWED_SCOPES.has(scope as SourceSuggestion["scope"]) ||
      typeof confidence !== "number" ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1 ||
      !valueOK(value) ||
      !rawTags ||
      rawTags.length > 12
    ) {
      return undefined;
    }
    const tags: string[] = [];
    for (const tag of rawTags) {
      if (
        typeof tag !== "string" ||
        !/^[a-z][a-z0-9_:-]{0,79}$/u.test(tag) ||
        sensitive(tag.replace(/[_:]/gu, " "))
      ) {
        return undefined;
      }
      tags.push(tag);
    }
    suggestions.push({
      connectionId,
      source: source as SourceSuggestion["source"],
      observedAt,
      kind: kind as SourceSuggestion["kind"],
      value,
      tags,
      confidence,
      scope: scope as SourceSuggestion["scope"],
    });
  }
  return {
    windowStart,
    windowEnd,
    timezone,
    expiresAt,
    retainOnDisconnect,
    allowedKinds,
    suggestions,
  };
}

function parseCollectionClaim(value: unknown): SuggestionCollectionClaim | undefined {
  const rec = readPlainObject(value);
  if (!rec) return undefined;
  const allowed = new Set(["batchId", "turnId", "requestSha256", "commandSha256"]);
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) return undefined;
  }
  if (
    !Object.hasOwn(rec, "batchId") ||
    !Object.hasOwn(rec, "turnId") ||
    !Object.hasOwn(rec, "requestSha256") ||
    !isUuid(rec.batchId) ||
    !validTurnId(rec.turnId) ||
    !isSha256(rec.requestSha256) ||
    (rec.commandSha256 !== undefined && !isSha256(rec.commandSha256))
  ) {
    return undefined;
  }
  return rec.commandSha256 === undefined
    ? { batchId: rec.batchId, turnId: rec.turnId, requestSha256: rec.requestSha256 }
    : {
        batchId: rec.batchId,
        turnId: rec.turnId,
        requestSha256: rec.requestSha256,
        commandSha256: rec.commandSha256,
      };
}

function parseReviewClaim(value: unknown): SuggestionReviewClaim | undefined {
  const rec = readPlainDataRecord(value, "requestSha256,turnId");
  if (!rec || !validTurnId(rec.turnId) || !isSha256(rec.requestSha256)) return undefined;
  return { turnId: rec.turnId, requestSha256: rec.requestSha256 };
}

function parseDecisionInput(
  value: unknown,
): { batchId: string; revision: number; decisions: SuggestionDecision[] } | undefined {
  const rec = readPlainDataRecord(value, "batchId,decisions,revision");
  if (!rec || !isUuid(rec.batchId)) return undefined;
  if (typeof rec.revision !== "number" || !Number.isSafeInteger(rec.revision) || rec.revision <= 0) {
    return undefined;
  }
  const rawDecisions = readPlainArray(rec.decisions);
  if (!rawDecisions || rawDecisions.length < 1 || rawDecisions.length > 10) return undefined;
  const allowedKeys = new Set(["suggestionId", "action", "editedValue", "scope"]);
  const seenIds = new Set<string>();
  const decisions: SuggestionDecision[] = [];
  for (const rawDecision of rawDecisions) {
    const d = readPlainObject(rawDecision);
    if (!d) return undefined;
    for (const key of Object.keys(d)) {
      if (!allowedKeys.has(key)) return undefined;
    }
    const { suggestionId, action, editedValue, scope } = d;
    if (!isUuid(suggestionId) || seenIds.has(suggestionId)) return undefined;
    if (action !== "accept" && action !== "reject") return undefined;
    if (editedValue !== undefined && (action !== "accept" || !valueOK(editedValue))) return undefined;
    if (scope !== undefined && !ALLOWED_SCOPES.has(scope as SourceSuggestion["scope"])) return undefined;
    seenIds.add(suggestionId);
    decisions.push({
      suggestionId,
      action,
      ...(editedValue !== undefined ? { editedValue } : {}),
      ...(scope !== undefined ? { scope: scope as SourceSuggestion["scope"] } : {}),
    });
  }
  return { batchId: rec.batchId, revision: rec.revision, decisions };
}

function readSourceGrant(value: unknown): SourceGrant | undefined {
  if (value === false) return undefined;
  const rec = readPlainDataRecord(value, "issuedAt");
  if (!rec || !validEpochMs(rec.issuedAt)) return undefined;
  return { issuedAt: rec.issuedAt };
}

export function collectionProposalMatchesStoredCommand(
  input: SuggestionProposal,
  text: string,
  batchId: string,
  arrivedAt: number,
  now: number,
): boolean {
  try {
    if (typeof text !== "string" || !isUuid(batchId) || !validEpochMs(arrivedAt) || !validEpochMs(now)) {
      return false;
    }
    const proposal = parseProposal(input);
    const command = parseNetworkCollectionCommand(text);
    const deadline = networkCollectionDeadline(arrivedAt, now);
    if (
      !proposal ||
      command?.kind !== "collect" ||
      command.batchId !== batchId ||
      deadline === undefined ||
      !validEpochMs(deadline)
    ) {
      return false;
    }
    const s = command.scope;
    return (
      proposal.windowStart === s.windowStart &&
      proposal.windowEnd === s.windowEnd &&
      proposal.timezone === s.timezone &&
      proposal.allowedKinds.length === s.fields.length &&
      proposal.allowedKinds.every((k, index) => k === s.fields[index]) &&
      proposal.retainOnDisconnect === s.retainAcceptedOnDisconnect &&
      proposal.expiresAt > now &&
      proposal.expiresAt <= deadline &&
      proposal.suggestions.every(
        x => s.sources.includes(x.source) && x.observedAt >= s.windowStart && x.observedAt < s.windowEnd,
      )
    );
  } catch {
    return false;
  }
}

function completedCleanupCounts(value: unknown): CleanupCounts | undefined {
  const v = readPlainDataRecord(value, "linkedFacts,pending,retainedAccepted");
  if (!v) return undefined;
  const { pending, retainedAccepted, linkedFacts } = v;
  if (![pending, retainedAccepted, linkedFacts].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) {
    return undefined;
  }
  return {
    pending: pending as number,
    retainedAccepted: retainedAccepted as number,
    linkedFacts: linkedFacts as number,
  };
}

export class ProfileSuggestions {
  private readonly boundFence?: { now: () => number; valid: () => boolean };

  constructor(
    private readonly sql: SQL,
    private readonly authorize: SuggestionAuthorization,
    private readonly authorizeOwner?: (owner: SuggestionOwner, tx: SQL) => Promise<boolean>,
    private readonly fence?: { now: () => number; valid: () => boolean },
  ) {
    if (!sql || typeof authorize !== "function") {
      throw new TypeError("Invalid ProfileSuggestions configuration");
    }
    if (authorizeOwner !== undefined && typeof authorizeOwner !== "function") {
      throw new TypeError("Invalid ProfileSuggestions authorizeOwner");
    }
    if (fence !== undefined) {
      const fenceRec = readPlainDataRecord(fence, "now,valid");
      if (!fenceRec || typeof fenceRec.now !== "function" || typeof fenceRec.valid !== "function") {
        throw new TypeError("Invalid ProfileSuggestions fence");
      }
      const rawNow = fenceRec.now as () => number;
      const rawValid = fenceRec.valid as () => boolean;
      this.boundFence = { now: () => rawNow(), valid: () => rawValid() };
    }
  }

  private checkAuthority(batch?: { expires_at: unknown }) {
    if (!this.boundFence) return;
    let now: unknown;
    let valid = false;
    try {
      now = this.boundFence.now();
      valid = validEpochMs(now) && this.boundFence.valid() === true;
    } catch {
      valid = false;
    }
    const batchExpiresAt = batch ? new Date(batch.expires_at as string | Date).getTime() : undefined;
    if (!valid || (batchExpiresAt !== undefined && (!validEpochMs(batchExpiresAt) || batchExpiresAt <= (now as number)))) {
      throw new Error("Suggestion authority expired during transaction");
    }
  }

  private at(now: number): number {
    if (!this.boundFence) return now;
    let current: unknown;
    try {
      current = this.boundFence.now();
    } catch {
      throw new Error("Suggestion authority expired during transaction");
    }
    if (!validEpochMs(current)) {
      throw new Error("Suggestion authority expired during transaction");
    }
    return current;
  }

  private async owned(tx: SQL, owner: SuggestionOwner, now: number) {
    return await this.ownerAuthorized(tx, owner) ? this.lockedMember(tx, owner, now) : undefined;
  }

  private async ownedMember(tx: SQL, owner: SuggestionOwner): Promise<{ id: string } | undefined> {
    if (!await this.ownerAuthorized(tx, owner)) return undefined;
    await tx`select id from platform.people where id=${owner.personId} for update`;
    const row = await this.ownerRow(tx, owner, true);
    this.checkAuthority();
    return row && { id: row.id };
  }

  private async ownerAuthorized(tx: SQL, owner: SuggestionOwner): Promise<boolean> {
    await tx`select set_config('app.app_id', ${owner.app}, true)`;
    if (!this.authorizeOwner) return true;
    try {
      return (await this.authorizeOwner({ ...owner }, tx)) === true;
    } catch {
      return false;
    }
  }

  private async safeAuthorize(
    owner: SuggestionOwner,
    consent: SuggestionSourceConsent,
    tx: SQL,
  ): Promise<SourceGrant | undefined> {
    try {
      return readSourceGrant(await this.authorize({ ...owner }, consent, tx));
    } catch {
      return undefined;
    }
  }

  private async lockedMember(tx: SQL, owner: SuggestionOwner, now: number) {
    await tx`select id from platform.people where id=${owner.personId} for update`;
    const member = await this.memberRow(tx, owner, true, now);
    this.checkAuthority();
    return member;
  }

  private async memberRow(tx: SQL, owner: SuggestionOwner, lock: boolean, now: number): Promise<{ id: string; eligible: boolean } | undefined> {
    const row = await this.ownerRow(tx, owner, lock);
    if (!row) return undefined;
    const adult = canBeMatched((await effectiveAgesOf(tx, owner.app, [row.id], now)).get(row.id));
    return { id: row.id, eligible: row.eligible && adult && !await personLedgerOptedOut(tx, owner.personId, owner.app) };
  }

  private async ownerRow(tx: SQL, owner: SuggestionOwner, lock: boolean): Promise<{ id: string; eligible: boolean } | undefined> {
    const [row] = await tx<{ id: string; eligible: boolean }[]>`select n.id,(n.account_status='active' and not n.opted_out
      and m.state in ('active','onboarding') and m.review is null
      and not exists(select 1 from platform.bans b where b.person_id=p.id or b.phone_hash=p.phone_hash)
      and not exists(select 1 from platform.suppression s where s.phone_hash=p.phone_hash)
      and not exists(select 1 from platform.phone_identities ph where ph.person_id=p.id and ph.hold is not null)) as eligible
      from network.members n join platform.people p on p.id=n.person_id
      join platform.memberships m on m.person_id=p.id and m.app_id=n.app_id
      where n.app_id=${owner.app} and p.id=${owner.personId} and p.deleted_at is null
        and m.state<>'removed' ${lock ? tx`for update of n, m` : tx``}`;
    return row;
  }

  private async batch(tx: SQL, owner: SuggestionOwner, id: string, now: number) {
    const member = await this.owned(tx, owner, now);
    return member ? this.batchRow(tx, owner, member.id, id) : undefined;
  }

  private async batchRow(tx: SQL, owner: SuggestionOwner, memberId: string, id: string, lock = true) {
    const rows = await tx`select * from platform.profile_suggestion_batches where id=${id} and app_id=${owner.app}
      and person_id=${owner.personId} and member_id=${memberId} and user_id=${owner.userId}
      and organization_id=${owner.organizationId} and chat_id=${owner.chatId} ${lock ? tx`for update` : tx``}`;
    return rows[0];
  }

  private async reviewTurn(tx: SQL, owner: SuggestionOwner, memberId: string, claim: SuggestionReviewClaim) {
    const [turn] = await tx`select i.response,i.action_receipts from platform.inbound i
      join platform.people p on p.phone_hash=i.sender_hash and p.id=${owner.personId}
      where i.id=${claim.turnId} and i.status='done' for update of i`;
    const response = readPlainObject(turn?.response);
    return response?.outcome === "open" && response.app === owner.app && response.memberId === memberId
      ? (turn as { action_receipts: Record<string, unknown> | null })
      : undefined;
  }

  private async replayReview(
    tx: SQL,
    owner: SuggestionOwner,
    memberId: string,
    batchId: string,
    stored: unknown,
    claim: SuggestionReviewClaim,
    now: number,
  ): Promise<StoredReviewResult> {
    const s = readPlainObject(stored);
    const response = s && s.state === "completed" ? readPlainObject(s.response) : undefined;
    const kinds: Record<string, StoredReview> = {
      saved: "StoredSaved",
      deleted: "StoredDeleted",
      preview: "StoredPreview",
    };
    const kind = typeof response?.kind === "string" && Object.hasOwn(kinds, response.kind) ? kinds[response.kind] : undefined;
    if (!kind || !s || !response) return { kind: "denied" };
    const b = kind === "StoredPreview" ? await this.batchRow(tx, owner, memberId, batchId) : undefined;
    const t = this.at(now);
    if (
      !storedReviewReplays(
        kind,
        true,
        s.requestHash === claim.requestSha256,
        !!b && b.revision === response.revision,
        !!b && new Date(b.expires_at).getTime() > t,
      )
    ) {
      return { kind: "denied" };
    }
    const ids = (v: unknown) => {
      const arr = readPlainArray(v);
      return arr && arr.every(x => typeof x === "string") ? (arr as string[]) : undefined;
    };
    if (kind === "StoredSaved") {
      const accepted = ids(response.accepted);
      const rejected = ids(response.rejected);
      return accepted && rejected ? { kind: "saved", accepted, rejected } : { kind: "denied" };
    }
    if (kind === "StoredDeleted") return { kind: "deleted" };
    const preview = await this.view(tx, b, t);
    return preview ? { kind: "preview", batch: preview } : { kind: "denied" };
  }

  async priorReview(
    owner: SuggestionOwner,
    batchId: string,
    claim: SuggestionReviewClaim,
    now: number,
  ): Promise<StoredReviewResult | undefined> {
    const parsedOwner = parseOwner(owner);
    const parsedClaim = parseReviewClaim(claim);
    if (!parsedOwner || !isUuid(batchId) || !parsedClaim || !validEpochMs(now)) return { kind: "denied" };
    return this.sql.begin(async tx => {
      const member = await this.owned(tx, parsedOwner, this.at(now));
      if (!member) return undefined;
      const turn = await this.reviewTurn(tx, parsedOwner, member.id, parsedClaim);
      const receipts = turn?.action_receipts === null ? {} : readPlainObject(turn?.action_receipts);
      const prior = receipts?.[reviewReceiptKey(batchId)];
      if (prior === undefined) return undefined;
      const result = await this.replayReview(tx, parsedOwner, member.id, batchId, prior, parsedClaim, now);
      this.checkAuthority();
      return result;
    });
  }

  private async claimReview(
    tx: SQL,
    owner: SuggestionOwner,
    memberId: string,
    batchId: string,
    claim: SuggestionReviewClaim,
    now: number,
  ): Promise<StoredReviewResult | "new"> {
    const turn = await this.reviewTurn(tx, owner, memberId, claim);
    if (!turn) return { kind: "denied" };
    const receipts = turn.action_receipts === null ? {} : readPlainObject(turn.action_receipts);
    if (!receipts) return { kind: "denied" };
    const key = reviewReceiptKey(batchId);
    const prior = Object.hasOwn(receipts, key) ? receipts[key] : undefined;
    if (prior !== undefined) return this.replayReview(tx, owner, memberId, batchId, prior, claim, now);
    return collectionReceiptHasRoom(Object.keys(receipts).length) ? "new" : { kind: "denied" };
  }

  private async keepReview(tx: SQL, batchId: string, claim: SuggestionReviewClaim | undefined, response: Record<string, unknown>) {
    if (claim) await tx`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${reviewReceiptKey(batchId)}],
      ${{ state: "completed", requestHash: claim.requestSha256, response }}::jsonb) where id=${claim.turnId}`;
  }

  private async view(tx: SQL, b: any, now: number): Promise<SuggestionReviewBatch | null> {
    if (new Date(b.expires_at).getTime() <= now) {
      await tx`update platform.profile_suggestions set status='expired',value=null,tags='{}' where batch_id=${b.id} and status='proposed'`;
      return null;
    }
    const rows = await tx`select * from platform.profile_suggestions where batch_id=${b.id} and status='proposed' order by id`;
    return { id: b.id, revision: b.revision, status: "pending", personId: b.person_id, app: b.app_id, chatId: b.chat_id,
      expiresAt: new Date(b.expires_at).getTime(), windowStart: new Date(b.window_start).getTime(), windowEnd: new Date(b.window_end).getTime(),
      timezone: b.timezone, retainOnDisconnect: b.retain_on_disconnect, allowedKinds: b.allowed_kinds,
      suggestions: rows.map((r: any) => ({ id: r.id, source: r.source, observedAt: new Date(r.observed_at).getTime(), kind: r.kind, value: r.value, tags: r.tags, confidence: r.confidence, scope: r.privacy_scope })) };
  }

  private async collectionTurn(tx: SQL, owner: SuggestionOwner, memberId: string, claim: SuggestionCollectionClaim,
    input: SuggestionProposal, batchId: string, now: number, lock: boolean) {
    const [turn] = await tx`select i.response,i.action_receipts,i.request_hash,i.arrived_at,m.body
      from platform.inbound i join platform.people p on p.phone_hash=i.sender_hash and p.id=${owner.personId}
      join network.messages m on m.app_id=${owner.app} and m.member_id=${memberId} and m.id=${`in:${claim.turnId.slice(4)}`} and m.direction='inbound'
      where i.id=${claim.turnId} and i.status='done' ${lock ? tx`for update of i` : tx``}`;
    const response = readPlainObject(turn?.response);
    const matches = response?.outcome === "open" && response.app === owner.app && response.memberId === memberId
      && isSha256(turn?.request_hash ?? "") && typeof turn?.body === "string"
      && (claim.commandSha256 === undefined || hash(turn.body) === claim.commandSha256)
      && collectionProposalMatchesStoredCommand(input, turn.body, batchId, new Date(turn.arrived_at).getTime(), this.at(now));
    return matches ? (turn as { action_receipts: Record<string, any> | null }) : undefined;
  }

  private async cleanedSinceGrant(tx: SQL, owner: SuggestionOwner, grants: { connectionId: string; issuedAt: number }[]): Promise<boolean> {
    for (const { connectionId, issuedAt } of new Map(grants.map(g => [`${g.connectionId}\u0000${g.issuedAt}`, g])).values()) {
      const revoked = await tx<{ revoked_at: Date }[]>`select revoked_at from platform.profile_suggestion_connection_receipts where app_id=${owner.app}
        and person_id=${owner.personId} and connection_id=${connectionId} and operation in ('disconnect','delete')`;
      const withdrawn = await tx<{ cutoff_at: number }[]>`select (r.value->>'cutoffAt')::float8 as cutoff_at from platform.inbound i
        join platform.people p on p.phone_hash=i.sender_hash and p.id=${owner.personId}
        cross join lateral jsonb_each(case when jsonb_typeof(i.action_receipts)='object' then i.action_receipts else '{}'::jsonb end) r
        where r.key like 'profile-withdrawal-v2:%' and r.value->>'app'=${owner.app} and r.value->>'connectionId'=${connectionId}
        and r.value->>'operation' in ('withdraw','delete') and jsonb_typeof(r.value->'cutoffAt')='number'`;
      const cutoffs = [...revoked.map(r => new Date(r.revoked_at).getTime()), ...withdrawn.map(r => Number(r.cutoff_at))];
      if (cutoffs.some(cutoffAt => Number.isFinite(cutoffAt) && cleanupCoversGrant(Math.floor(cutoffAt), issuedAt))) return true;
    }
    return false;
  }

  async propose(
    owner: SuggestionOwner,
    input: SuggestionProposal,
    now: number,
    claim?: SuggestionCollectionClaim,
  ): Promise<SuggestionReviewBatch | null> {
    const parsedOwner = parseOwner(owner);
    const parsedInput = parseProposal(input);
    const parsedClaim = claim === undefined ? undefined : parseCollectionClaim(claim);
    if (!parsedOwner || !parsedInput || !validEpochMs(now) || parsedInput.expiresAt <= now) return null;
    if (claim !== undefined && !parsedClaim) return null;
    for (const s of parsedInput.suggestions) {
      if (!observedTimeAllowed(s.source === "google_calendar", s.observedAt, now)) return null;
    }
    return this.sql.begin(async tx => {
      const member = await this.ownerAuthorized(tx, parsedOwner)
        ? await this.memberRow(tx, parsedOwner, false, this.at(now))
        : undefined;
      let collection = stepSource(initialSource, {
        type: "startSourceCollection",
        eligible: !!member?.eligible,
        claimed: !!parsedClaim,
      });
      if (!member || collection.phase === "SourceDenied") return null;
      const id = parsedClaim?.batchId ?? randomUUID();
      if (parsedClaim) {
        collection = stepSource(collection, {
          type: "readCollectionTurn",
          matches: !!await this.collectionTurn(tx, parsedOwner, member.id, parsedClaim, parsedInput, id, now, false),
        });
      }
      if (collection.phase !== "CheckingLiveSources") return null;
      const scopeKey = (s: Pick<SourceSuggestion, "source" | "connectionId">) => `${s.source}\u0000${s.connectionId}`;
      const grants = new Map<string, number>();
      let allowed = true;
      for (const [key, s] of new Map(parsedInput.suggestions.map(s => [scopeKey(s), s]))) {
        const grant = await this.safeAuthorize(
          parsedOwner,
          {
            connectionId: s.connectionId,
            source: s.source,
            windowStart: parsedInput.windowStart,
            windowEnd: parsedInput.windowEnd,
            timezone: parsedInput.timezone,
            allowedKinds: [...parsedInput.allowedKinds],
            retainOnDisconnect: parsedInput.retainOnDisconnect,
          },
          tx,
        );
        allowed = !!grant;
        if (!grant) break;
        grants.set(key, grant.issuedAt);
      }
      const after = allowed ? await this.lockedMember(tx, parsedOwner, this.at(now)) : undefined;
      const collectionTurn = after && parsedClaim
        ? await this.collectionTurn(tx, parsedOwner, after.id, parsedClaim, parsedInput, id, now, true)
        : undefined;
      const cleanedSince = !!after && await this.cleanedSinceGrant(
        tx,
        parsedOwner,
        parsedInput.suggestions.map(s => ({ connectionId: s.connectionId, issuedAt: grants.get(scopeKey(s))! })),
      );
      collection = stepSource(collection, {
        type: "readLiveSourceConsent",
        allowed,
        stillEligible: !!after && after.id === member.id && after.eligible && (!parsedClaim || !!collectionTurn) && !cleanedSince,
      });
      if (collection.phase !== "ReadingCollectionReceipt") return null;
      this.checkAuthority({ expires_at: new Date(parsedInput.expiresAt) });
      const receiptKey = parsedClaim ? `profile-collect:${id}` : undefined;
      const inputSha256 = hash(JSON.stringify(parsedInput));
      const turnReceipts = parsedClaim
        ? (collectionTurn!.action_receipts === null ? {} : readPlainObject(collectionTurn!.action_receipts))
        : {};
      if (!turnReceipts) return null;
      const rawPrior = receiptKey && Object.hasOwn(turnReceipts, receiptKey) ? turnReceipts[receiptKey] : undefined;
      const priorObj = rawPrior !== undefined ? readPlainObject(rawPrior) : undefined;
      const priorResponse = priorObj ? readPlainObject(priorObj.response) : undefined;
      collection = stepSource(collection, {
        type: "readCollectionReceipt",
        prior: rawPrior !== undefined,
        matches:
          !!priorObj &&
          priorObj.state === "completed" &&
          priorObj.requestHash === parsedClaim?.requestSha256 &&
          priorResponse?.kind === "profile_collection" &&
          priorResponse.inputSha256 === inputSha256 &&
          priorResponse.batchId === id,
      });
      if (collection.phase === "ReplayingCollection") {
        const [b] = await tx`select * from platform.profile_suggestion_batches where id=${id} and app_id=${parsedOwner.app}
          and person_id=${parsedOwner.personId} and member_id=${member.id} and user_id=${parsedOwner.userId}
          and organization_id=${parsedOwner.organizationId} and chat_id=${parsedOwner.chatId} for update`;
        if (!b) return null;
        const rows = collectionRevisionIsOriginal(b.revision)
          ? await tx<{ status: string }[]>`select status from platform.profile_suggestions where batch_id=${id}`
          : [];
        collection = stepSource(collection, {
          type: "checkCollectionReplay",
          revision: b.revision,
          sameCount: rows.length === parsedInput.suggestions.length,
          onlyPending: rows.every(r => r.status === "proposed"),
        });
        if (collection.phase !== "CollectionReadyToReplay") return null;
        const preview = await this.view(tx, b, this.at(now));
        this.checkAuthority(b);
        return preview;
      }
      if (collection.phase !== "SavingCollection") return null;
      const receiptCount = parsedClaim ? Object.keys(turnReceipts).length : 0;
      const batchIdUnused = !receiptKey || (collectionReceiptHasRoom(receiptCount)
        && !(await tx`select 1 from platform.inbound where jsonb_exists(action_receipts,${receiptKey}) limit 1`).length
        && !(await tx`select 1 from platform.profile_suggestion_batches where id=${id}`).length);
      collection = stepSource(collection, { type: "checkCollectionSave", receiptCount, batchIdUnused });
      if (collection.phase !== "CollectionReadyToSave") return null;
      const [b] = await tx`insert into platform.profile_suggestion_batches(id,app_id,person_id,member_id,user_id,organization_id,chat_id,created_at,expires_at,window_start,window_end,timezone,allowed_kinds,retain_on_disconnect)
        values(${id},${parsedOwner.app},${parsedOwner.personId},${member.id},${parsedOwner.userId},${parsedOwner.organizationId},${parsedOwner.chatId},${new Date(now)},${new Date(parsedInput.expiresAt)},${new Date(parsedInput.windowStart)},${new Date(parsedInput.windowEnd)},${parsedInput.timezone},${tx.array(parsedInput.allowedKinds,"TEXT")},${parsedInput.retainOnDisconnect}) returning *`;
      for (const s of parsedInput.suggestions) await tx`insert into platform.profile_suggestions(id,batch_id,app_id,connection_id,source,observed_at,kind,confidence,value,tags,original_value_hash,privacy_scope,source_authorized_at)
        values(${randomUUID()},${id},${parsedOwner.app},${s.connectionId},${s.source},${new Date(s.observedAt)},${s.kind},${s.confidence},${s.value.trim()},${tx.array(s.tags,"TEXT")},${hash(s.value.trim())},${s.scope},${new Date(grants.get(scopeKey(s))!)})`;
      if (parsedClaim) await tx`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${receiptKey!}],
        ${{ state: "completed", requestHash: parsedClaim.requestSha256, response: { kind: "profile_collection", inputSha256, batchId: id } }}::jsonb) where id=${parsedClaim.turnId}`;
      const preview = await this.view(tx, b, this.at(now));
      this.checkAuthority(b);
      return preview;
    });
  }

  async getPendingBatch(owner: SuggestionOwner, id: string, now: number): Promise<SuggestionReviewBatch | null> {
    const parsedOwner = parseOwner(owner);
    if (!parsedOwner || !isUuid(id) || !validEpochMs(now)) return null;
    return this.sql.begin(async tx => {
      const b = await this.batch(tx, parsedOwner, id, this.at(now));
      const value = b ? await this.view(tx, b, this.at(now)) : null;
      this.checkAuthority(value ? b : undefined);
      return value;
    });
  }

  async decide(
    owner: SuggestionOwner,
    input: { batchId: string; revision: number; decisions: SuggestionDecision[] },
    now: number,
    claim?: SuggestionReviewClaim,
  ): Promise<StoredReviewResult> {
    const parsedOwner = parseOwner(owner);
    const parsedInput = parseDecisionInput(input);
    const parsedClaim = claim === undefined ? undefined : parseReviewClaim(claim);
    if (!parsedOwner || !parsedInput || !validEpochMs(now) || (claim !== undefined && !parsedClaim)) {
      return { kind: "denied" };
    }
    return this.sql.begin(async tx => {
      const unlocked = await this.ownerAuthorized(tx, parsedOwner)
        ? await this.memberRow(tx, parsedOwner, false, this.at(now))
        : undefined;
      const granted = unlocked
        ? await this.acceptGrants(tx, parsedOwner, unlocked, parsedInput)
        : new Map<string, { connectionId: string; issuedAt: number }>();
      const member = unlocked ? await this.lockedMember(tx, parsedOwner, this.at(now)) : undefined;
      if (!member || member.id !== unlocked!.id) return { kind: "denied" };
      if (granted.size > 0 && await this.cleanedSinceGrant(tx, parsedOwner, [...granted.values()])) {
        return { kind: "denied" };
      }
      const claimed = parsedClaim
        ? await this.claimReview(tx, parsedOwner, member.id, parsedInput.batchId, parsedClaim, now)
        : "new";
      if (claimed !== "new") { this.checkAuthority(); return claimed; }
      const b = await this.batchRow(tx, parsedOwner, member.id, parsedInput.batchId);
      if (b && new Date(b.expires_at).getTime() <= this.at(now)) {
        await tx`update platform.profile_suggestions set status='expired',value=null,tags='{}' where batch_id=${b.id} and status='proposed'`;
        return { kind: "denied" };
      }
      if (!b || b.revision !== parsedInput.revision) return { kind: "denied" };
      const rows = await tx`select * from platform.profile_suggestions where batch_id=${b.id} order by id for update`;
      for (const d of parsedInput.decisions) {
        const s = rows.find((r: any) => r.id === d.suggestionId);
        if (
          !s ||
          s.status !== "proposed" ||
          (d.action === "accept" && !sourceUseAllowed(granted.has(`${s.source}\u0000${s.connection_id}`), member.eligible))
        ) {
          return { kind: "denied" };
        }
      }
      this.checkAuthority(b);
      if (
        parsedInput.decisions.some(
          d =>
            d.editedValue !== undefined ||
            (d.scope !== undefined && d.scope !== rows.find((r: any) => r.id === d.suggestionId).privacy_scope),
        )
      ) {
        for (const d of parsedInput.decisions) if (d.action === "accept") await tx`update platform.profile_suggestions
          set value=coalesce(${d.editedValue?.trim() ?? null},value),privacy_scope=coalesce(${d.scope ?? null},privacy_scope),
            tags=case when ${d.editedValue !== undefined} then '{}'::text[] else tags end where id=${d.suggestionId}`;
        const [updated] = await tx`update platform.profile_suggestion_batches set revision=revision+1 where id=${b.id} returning *`;
        const preview = await this.view(tx, updated, this.at(now));
        await this.keepReview(tx, b.id, parsedClaim, { kind: "preview", revision: updated.revision });
        this.checkAuthority(b);
        return { kind: "preview", batch: preview! };
      }
      const accepted: string[] = [], rejected: string[] = [];
      for (const d of parsedInput.decisions) {
        this.checkAuthority(b);
        const s = rows.find((r: any) => r.id === d.suggestionId)!;
        if (d.action === "accept") {
          const factId = `source-suggestion:${s.id}`;
          await tx`insert into network.facets(app_id,id,member_id,kind,value,tags,privacy_scope,provenance,source,confidence,status,valid_from,observed_at)
            values(${parsedOwner.app},${factId},${b.member_id},${s.kind},${s.value},${tx.array(s.tags,"TEXT")},${s.privacy_scope},'inferred',${s.source},${s.confidence},'confirmed',${new Date(Math.min(new Date(s.observed_at).getTime(), this.at(now)))},${new Date(s.observed_at)})`;
          await tx`update platform.profile_suggestions set status='accepted',fact_id=${factId},value=null,tags='{}' where id=${s.id}`;
          accepted.push(s.id);
        } else {
          await tx`update platform.profile_suggestions set status='rejected',value=null,tags='{}' where id=${s.id}`;
          rejected.push(s.id);
        }
      }
      await tx`update platform.profile_suggestion_batches set revision=revision+1 where id=${b.id}`;
      await this.keepReview(tx, b.id, parsedClaim, { kind: "saved", accepted, rejected });
      this.checkAuthority(b);
      return { kind: "saved", accepted, rejected };
    });
  }

  private async acceptGrants(
    tx: SQL,
    owner: SuggestionOwner,
    member: { id: string; eligible: boolean },
    input: { batchId: string; decisions: SuggestionDecision[] },
  ): Promise<Map<string, { connectionId: string; issuedAt: number }>> {
    const granted = new Map<string, { connectionId: string; issuedAt: number }>();
    const b = member.eligible && input.decisions.some(d => d.action === "accept")
      ? await this.batchRow(tx, owner, member.id, input.batchId, false)
      : undefined;
    if (!b) return granted;
    const accepted = new Set(input.decisions.filter(d => d.action === "accept").map(d => d.suggestionId));
    const rows = await tx`select id,source,connection_id from platform.profile_suggestions where batch_id=${b.id} and status='proposed' order by id`;
    for (const r of rows.filter((r: any) => accepted.has(r.id))) {
      const key = `${r.source}\u0000${r.connection_id}`;
      if (granted.has(key)) continue;
      const grant = await this.safeAuthorize(
        owner,
        {
          connectionId: r.connection_id,
          source: r.source,
          windowStart: new Date(b.window_start).getTime(),
          windowEnd: new Date(b.window_end).getTime(),
          timezone: b.timezone,
          allowedKinds: b.allowed_kinds,
          retainOnDisconnect: b.retain_on_disconnect,
        },
        tx,
      );
      if (!grant) return new Map();
      granted.set(key, { connectionId: r.connection_id, issuedAt: grant.issuedAt });
    }
    return granted;
  }

  async deleteBatch(
    owner: SuggestionOwner,
    id: string,
    review?: { claim: SuggestionReviewClaim; now: number },
  ): Promise<boolean> {
    const parsedOwner = parseOwner(owner);
    if (!parsedOwner || !isUuid(id)) return false;
    let parsedReview: { claim: SuggestionReviewClaim; now: number } | undefined;
    if (review !== undefined) {
      const rec = readPlainDataRecord(review, "claim,now");
      const claim = rec ? parseReviewClaim(rec.claim) : undefined;
      if (!rec || !claim || !validEpochMs(rec.now)) return false;
      parsedReview = { claim, now: rec.now };
    }
    return this.sql.begin(async tx => {
      const memberId = (await this.ownedMember(tx, parsedOwner))?.id;
      if (!memberId) return false;
      const claimed = parsedReview
        ? await this.claimReview(tx, parsedOwner, memberId, id, parsedReview.claim, parsedReview.now)
        : "new";
      if (claimed !== "new") { this.checkAuthority(); return claimed.kind === "deleted"; }
      const b = await this.batchRow(tx, parsedOwner, memberId, id);
      if (!b) return false;
      this.checkAuthority();
      await this.keepReview(tx, b.id, parsedReview?.claim, { kind: "deleted" });
      await tx`delete from platform.profile_suggestion_batches where id=${b.id}`;
      this.checkAuthority();
      return true;
    });
  }

  private async cleanupRows(tx: SQL, owner: SuggestionOwner, batchId: string, connectionId: string, cutoffAt: number) {
    const rows = await tx<{ id: string; status: string; fact_id: string | null; source_authorized_at: Date }[]>`select id,status,fact_id,source_authorized_at
      from platform.profile_suggestions where app_id=${owner.app} and batch_id=${batchId} and connection_id=${connectionId}
      order by id for update`;
    return rows.filter(row => cleanupCoversGrant(cutoffAt, new Date(row.source_authorized_at).getTime()));
  }

  private async cleanupCounts(tx: SQL, owner: SuggestionOwner, memberId: string, connectionId: string, cutoffAt: number,
    retainedNeedsChoice: boolean): Promise<CleanupCounts> {
    const rows = await tx<{ status: string; retain: boolean; linked: boolean; source_authorized_at: Date }[]>`select s.status,
      b.retain_on_disconnect as retain,f.id is not null as linked,s.source_authorized_at
      from platform.profile_suggestion_batches b join platform.profile_suggestions s on s.batch_id=b.id and s.app_id=b.app_id
      left join network.facets f on f.id=s.fact_id and f.app_id=b.app_id and f.member_id=b.member_id
      where b.app_id=${owner.app} and b.person_id=${owner.personId} and b.member_id=${memberId}
      and b.user_id=${owner.userId} and b.organization_id=${owner.organizationId} and b.chat_id=${owner.chatId}
      and s.connection_id=${connectionId}`;
    const covered = rows.filter(row => cleanupCoversGrant(cutoffAt, new Date(row.source_authorized_at).getTime()));
    return { pending: covered.filter(row => row.status === "proposed").length,
      retainedAccepted: covered.filter(row => row.status === "accepted" && (!retainedNeedsChoice || row.retain)).length,
      linkedFacts: covered.filter(row => row.linked).length };
  }

  async disconnect(owner: SuggestionOwner, connectionId: string): Promise<void> {
    const parsedOwner = parseOwner(owner);
    if (!parsedOwner || !validId(connectionId, 200)) return;
    await this.sql.begin(async tx => {
      const member = await this.ownedMember(tx, parsedOwner);
      if (!member) return;
      const batches = await tx`select * from platform.profile_suggestion_batches where app_id=${parsedOwner.app} and person_id=${parsedOwner.personId}
        and member_id=${member.id} and user_id=${parsedOwner.userId} and organization_id=${parsedOwner.organizationId} for update`;
      for (const b of batches) {
        const rows = await tx`select * from platform.profile_suggestions where batch_id=${b.id} and connection_id=${connectionId} for update`;
        for (const s of rows) {
          if (suggestionCleanupAction("disconnect", s.status, b.retain_on_disconnect) === "KeepSuggestion") continue;
          if (s.fact_id) await tx`delete from network.facets where id=${s.fact_id} and app_id=${parsedOwner.app}`;
          await tx`update platform.profile_suggestions set status='withdrawn',value=null,tags='{}',fact_id=null where id=${s.id}`;
        }
        await tx`update platform.profile_suggestion_batches set revision=revision+1 where id=${b.id}`;
      }
    });
  }

  async applyRevokedConnection(
    owner: SuggestionOwner,
    request: ProfileReviewDisconnectRequest,
    proof: ProfileReviewDisconnectProof,
    fence: () => boolean,
  ): Promise<CleanupCounts | null> {
    const denied = new Error("Revoked connection authority changed");
    const parsedOwner = parseOwner(owner);
    const reqObj = readPlainObject(request);
    const proofObj = readPlainObject(proof);
    if (!parsedOwner || !reqObj || !proofObj || typeof fence !== "function") return null;
    const parsedRequest = parseProfileReviewDisconnectRequest({ ...reqObj });
    if (
      !parsedRequest ||
      typeof proofObj.requestSha256 !== "string" ||
      !validEpochMs(proofObj.revokedAt) ||
      !validEpochMs(proofObj.issuedAt) ||
      !validEpochMs(proofObj.expiresAt)
    ) {
      return null;
    }
    const proofSnapshot = { ...proofObj };
    const requestSha256 = proofObj.requestSha256;
    const valid = () => {
      try {
        if (!this.boundFence || !this.authorizeOwner || fence() !== true) return false;
        const currentNow = this.boundFence.now();
        if (!validEpochMs(currentNow)) return false;
        const parsedProof = parseProfileReviewDisconnectProof(
          proofSnapshot,
          parsedRequest,
          requestSha256,
          currentNow,
        );
        return (
          !!parsedProof &&
          parsedOwner.personId === parsedProof.personId &&
          parsedOwner.app === parsedProof.app &&
          parsedOwner.userId === parsedProof.userId &&
          parsedOwner.organizationId === parsedProof.organizationId &&
          parsedOwner.chatId === parsedProof.chatId
        );
      } catch {
        return false;
      }
    };
    if (!valid()) return null;
    const revokedAt = proofObj.revokedAt;
    try {
      return await this.sql.begin(async tx => {
        const member = await this.ownedMember(tx, parsedOwner);
        const cleanup = stepSource(initialSource, {
          type: "startSourceCleanup",
          authorized: !!member && member.id === parsedRequest.memberId && valid(),
          ownerWithdrawal: false,
        });
        if (!member || cleanup.phase !== "ReadingCleanupReceipt") return null;
        const [previous] = await tx`select * from platform.profile_suggestion_connection_receipts where request_nonce=${parsedRequest.requestNonce}`;
        if (previous) {
          const stored = readPlainDataRecord(previous.result, "counts,purpose,version");
          const counts =
            stored &&
            stored.version === 1 &&
            stored.purpose === "network-profile-review-revoked-owner-v1"
              ? completedCleanupCounts(stored.counts)
              : undefined;
          const replay = stepSource(cleanup, {
            type: "readCleanupReceipt",
            prior: true,
            matches:
              !!counts &&
              previous.request_hash === requestSha256 &&
              previous.event_id === parsedRequest.revokedEventId &&
              previous.operation === parsedRequest.operation &&
              previous.app_id === parsedOwner.app &&
              previous.person_id === parsedOwner.personId &&
              previous.member_id === parsedRequest.memberId &&
              previous.user_id === parsedOwner.userId &&
              previous.organization_id === parsedOwner.organizationId &&
              previous.chat_id === parsedOwner.chatId &&
              previous.connection_id === parsedRequest.connectionId &&
              new Date(previous.revoked_at).getTime() === revokedAt,
          });
          if (!counts || replay.phase !== "ReplayingCleanup") return null;
          const current = await this.ownedMember(tx, parsedOwner);
          const confirmed = stepSource(replay, {
            type: "confirmSourceCleanup",
            authorized: !!current && current.id === parsedRequest.memberId && valid(),
          });
          return confirmed.phase === "CleanupConfirmed" ? counts : null;
        }
        const applying = stepSource(cleanup, { type: "readCleanupReceipt", prior: false, matches: false });
        if (applying.phase !== "ApplyingCleanup") return null;
        const batches = await tx`select id,retain_on_disconnect from platform.profile_suggestion_batches
          where app_id=${parsedOwner.app} and person_id=${parsedOwner.personId} and member_id=${member.id}
          and user_id=${parsedOwner.userId} and organization_id=${parsedOwner.organizationId} and chat_id=${parsedOwner.chatId}
          order by id for update`;
        for (const batch of batches) {
          const rows = await this.cleanupRows(tx, parsedOwner, batch.id, parsedRequest.connectionId, revokedAt);
          let changed = false;
          for (const row of rows) {
            const action = suggestionCleanupAction(parsedRequest.operation, row.status, batch.retain_on_disconnect);
            if (action === "KeepSuggestion") continue;
            if (row.fact_id) await tx`delete from network.facets where id=${row.fact_id} and app_id=${parsedOwner.app} and member_id=${member.id}`;
            if (action === "DeleteSuggestion") await tx`delete from platform.profile_suggestions where id=${row.id} and app_id=${parsedOwner.app} and batch_id=${batch.id}`;
            else await tx`update platform.profile_suggestions set status='withdrawn',value=null,tags='{}',fact_id=null
              where id=${row.id} and app_id=${parsedOwner.app} and batch_id=${batch.id}`;
            changed = true;
          }
          if (changed) await tx`update platform.profile_suggestion_batches set revision=revision+1 where id=${batch.id} and app_id=${parsedOwner.app}`;
        }
        const result = await this.cleanupCounts(tx, parsedOwner, member.id, parsedRequest.connectionId, revokedAt, true);
        const receipt = await tx`insert into platform.profile_suggestion_connection_receipts
          (request_nonce,request_hash,event_id,operation,app_id,person_id,member_id,user_id,organization_id,chat_id,connection_id,revoked_at,result)
          values(${parsedRequest.requestNonce},${requestSha256},${parsedRequest.revokedEventId},${parsedRequest.operation},${parsedOwner.app},
            ${parsedOwner.personId},${member.id},${parsedOwner.userId},${parsedOwner.organizationId},${parsedOwner.chatId},${parsedRequest.connectionId},${new Date(revokedAt)},
            ${{ version: 1, purpose: "network-profile-review-revoked-owner-v1", counts: result }}::jsonb)
          on conflict(request_nonce) do nothing returning request_nonce`;
        if (!receipt.length) throw denied;
        const finalMember = await this.ownedMember(tx, parsedOwner);
        const confirmed = stepSource(applying, {
          type: "confirmSourceCleanup",
          authorized: !!finalMember && finalMember.id === parsedRequest.memberId && valid(),
        });
        if (confirmed.phase !== "CleanupConfirmed") throw denied;
        return result;
      });
    } catch (error) { if (error === denied) return null; throw error; }
  }

  async applyOwnerWithdrawal(
    owner: SuggestionOwner,
    request: ProfileReviewWithdrawalRequest,
    proof: ProfileReviewWithdrawalProof,
    fence: () => boolean,
  ): Promise<CleanupCounts | null> {
    const denied = new Error("Owner withdrawal authority changed");
    const parsedOwner = parseOwner(owner);
    const reqObj = readPlainObject(request);
    const proofObj = readPlainObject(proof);
    if (!parsedOwner || !reqObj || !proofObj || typeof fence !== "function") return null;
    const parsedRequest = parseProfileReviewWithdrawalRequest({ ...reqObj });
    if (
      !parsedRequest ||
      typeof proofObj.requestSha256 !== "string" ||
      !validEpochMs(proofObj.cutoffAt) ||
      !validEpochMs(proofObj.issuedAt) ||
      !validEpochMs(proofObj.expiresAt)
    ) {
      return null;
    }
    const proofSnapshot = { ...proofObj };
    const requestSha256 = proofObj.requestSha256;
    let verifiedProof: ProfileReviewWithdrawalProof | undefined;
    const valid = () => {
      try {
        if (!this.boundFence || !this.authorizeOwner || fence() !== true) return false;
        const currentNow = this.boundFence.now();
        if (!validEpochMs(currentNow)) return false;
        const parsedProof = parseProfileReviewWithdrawalProof(
          proofSnapshot,
          parsedRequest,
          requestSha256,
          currentNow,
        );
        if (!parsedProof) return false;
        verifiedProof = parsedProof;
        return (
          parsedOwner.personId === parsedProof.personId &&
          parsedOwner.app === parsedProof.app &&
          parsedOwner.userId === parsedProof.userId &&
          parsedOwner.organizationId === parsedProof.organizationId &&
          parsedOwner.chatId === parsedProof.chatId
        );
      } catch {
        return false;
      }
    };
    if (!valid() || !verifiedProof) return null;
    const m = { ...verifiedProof };
    try {
      return await this.sql.begin(async tx => {
        const member = await this.ownedMember(tx, parsedOwner);
        const cleanup = stepSource(initialSource, {
          type: "startSourceCleanup",
          authorized: !!member && member.id === parsedRequest.memberId && valid(),
          ownerWithdrawal: true,
        });
        if (!member || cleanup.phase !== "CheckingWithdrawalTurn") return null;
        const turnId = `msg:${m.channel}:${m.messageId}`;
        const receiptKey = `profile-withdrawal-v2:${parsedRequest.withdrawalId}`;
        const [turn] = await tx`select i.response,i.action_receipts,i.request_hash,msg.body
          from platform.inbound i join platform.people p on p.phone_hash=i.sender_hash and p.id=${parsedOwner.personId}
          join network.messages msg on msg.app_id=${parsedOwner.app} and msg.member_id=${member.id}
            and msg.id=${`in:${m.channel}:${m.messageId}`} and msg.direction='inbound'
          where i.id=${turnId} and i.status='done' for update of i,msg`;
        const turnResponse = readPlainObject(turn?.response);
        const bound = stepSource(cleanup, {
          type: "readWithdrawalTurn",
          matches:
            !!turn &&
            turnResponse?.outcome === "open" &&
            turnResponse.app === parsedOwner.app &&
            turnResponse.memberId === member.id &&
            isSha256(turn.request_hash ?? "") &&
            typeof turn.body === "string" &&
            hash(turn.body) === m.commandSha256,
        });
        if (bound.phase !== "ReadingCleanupReceipt") return null;
        const receipts = turn.action_receipts === null ? {} : readPlainObject(turn.action_receipts);
        if (!receipts) return null;
        const identity = {
          state: "completed",
          version: 2,
          purpose: "network-profile-review-withdrawal-v2",
          operation: parsedRequest.operation,
          requestHash: m.requestSha256,
          withdrawalId: parsedRequest.withdrawalId,
          requestNonce: parsedRequest.requestNonce,
          connectionId: parsedRequest.connectionId,
          cutoffAt: m.cutoffAt,
          app: parsedOwner.app,
          personId: parsedOwner.personId,
          memberId: parsedRequest.memberId,
          userId: parsedOwner.userId,
          organizationId: parsedOwner.organizationId,
          chatId: parsedOwner.chatId,
          channel: m.channel,
          messageId: m.messageId,
          commandSha256: m.commandSha256,
          inboundRequestHash: turn.request_hash,
        };
        const usesReceipt = ownerCleanupUsesReceipt(parsedRequest.operation);
        if (usesReceipt) {
          const rawPrevious = Object.hasOwn(receipts, receiptKey) ? receipts[receiptKey] : undefined;
          if (rawPrevious !== undefined) {
            const previous = readPlainObject(rawPrevious);
            const counts =
              previous &&
              Object.keys(previous).length === Object.keys(identity).length + 1 &&
              Object.hasOwn(previous, "result") &&
              Object.entries(identity).every(([key, value]) => previous[key] === value)
                ? completedCleanupCounts(previous.result)
                : undefined;
            const replay = stepSource(bound, { type: "readCleanupReceipt", prior: true, matches: !!counts });
            if (!counts || replay.phase !== "ReplayingCleanup") return null;
            const current = await this.ownedMember(tx, parsedOwner);
            const confirmed = stepSource(replay, {
              type: "confirmSourceCleanup",
              authorized: !!current && current.id === parsedRequest.memberId && valid(),
            });
            return confirmed.phase === "CleanupConfirmed" ? counts : null;
          }
          if (Object.keys(receipts).length >= 16) return null;
          if ((await tx`select id from platform.inbound where jsonb_exists(action_receipts,${receiptKey}) limit 1`).length) return null;
        }
        const applying = stepSource(bound, { type: "readCleanupReceipt", prior: false, matches: false });
        if (applying.phase !== "ApplyingCleanup") return null;
        const batches = await tx`select id from platform.profile_suggestion_batches where app_id=${parsedOwner.app}
          and person_id=${parsedOwner.personId} and member_id=${member.id} and user_id=${parsedOwner.userId}
          and organization_id=${parsedOwner.organizationId} and chat_id=${parsedOwner.chatId}
          order by id for update`;
        for (const batch of batches) {
          const rows = await this.cleanupRows(tx, parsedOwner, batch.id, parsedRequest.connectionId, m.cutoffAt);
          let changed = false;
          for (const row of rows) {
            const action = suggestionCleanupAction(parsedRequest.operation, row.status, false);
            if (action === "KeepSuggestion") continue;
            if (action === "DeleteSuggestion") {
              if (row.fact_id) await tx`delete from network.facets where app_id=${parsedOwner.app} and member_id=${member.id} and id=${row.fact_id}`;
              await tx`delete from platform.profile_suggestions where id=${row.id} and app_id=${parsedOwner.app} and batch_id=${batch.id}`;
            } else {
              await tx`update platform.profile_suggestions set status='withdrawn',value=null,tags='{}',fact_id=null
                where id=${row.id} and app_id=${parsedOwner.app} and batch_id=${batch.id} and status='proposed'`;
            }
            changed = true;
          }
          if (changed) await tx`update platform.profile_suggestion_batches set revision=revision+1 where id=${batch.id} and app_id=${parsedOwner.app}`;
        }
        const result = await this.cleanupCounts(tx, parsedOwner, member.id, parsedRequest.connectionId, m.cutoffAt, false);
        if (usesReceipt) await tx`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${receiptKey}],
          ${{ ...identity, result }}::jsonb) where id=${turnId}`;
        const after = await this.ownedMember(tx, parsedOwner);
        const confirmed = stepSource(applying, {
          type: "confirmSourceCleanup",
          authorized: !!after && after.id === parsedRequest.memberId && valid(),
        });
        if (confirmed.phase !== "CleanupConfirmed") throw denied;
        return result;
      });
    } catch (error) { if (error === denied) return null; throw error; }
  }

  async applyRetention(app: AppId, now: number): Promise<void> {
    if (!isAppId(app) || !validEpochMs(now)) return;
    const cutoff = suggestionRetentionCutoff(now);
    await this.sql.begin(async tx => {
      await tx`select set_config('app.app_id', ${app}, true)`;
      await tx`with expired as (select b.id from platform.profile_suggestion_batches b where b.app_id=${app}
        and b.expires_at<=${new Date(now)} and exists(select 1 from platform.profile_suggestions s where s.batch_id=b.id and s.status='proposed')
        order by b.expires_at limit 100 for update skip locked)
        update platform.profile_suggestions s set status='expired',value=null,tags='{}'
        from expired e where s.batch_id=e.id and s.app_id=${app} and s.status='proposed'`;
      const rows = await tx<{ id: string; status: string; has_fact: boolean; expires_at: Date }[]>`select s.id,s.status,s.fact_id is not null as has_fact,b.expires_at
        from platform.profile_suggestions s
        join platform.profile_suggestion_batches b on b.id=s.batch_id and b.app_id=s.app_id
        where s.app_id=${app} and b.expires_at<${new Date(cutoff)} and s.status<>'proposed' and (s.status<>'accepted' or s.fact_id is null)
        order by b.expires_at limit 500 for update of s skip locked`;
      const purged = rows.filter(r => suggestionPastRetention(r.status, r.has_fact, new Date(r.expires_at).getTime(), cutoff)).map(r => r.id);
      if (purged.length) await tx`delete from platform.profile_suggestions where app_id=${app} and id in ${tx(purged)}`;
      const batches = await tx`select b.id,b.expires_at,(select count(*)::int from platform.profile_suggestions s where s.batch_id=b.id) as remaining
        from platform.profile_suggestion_batches b where b.app_id=${app} and b.expires_at<${new Date(cutoff)}
        and not exists(select 1 from platform.profile_suggestions s where s.batch_id=b.id)
        order by b.expires_at limit 500 for update of b skip locked`;
      const empty = batches.filter((b: any) => batchPastRetention(b.remaining, new Date(b.expires_at).getTime(), cutoff)).map((b: any) => b.id as string);
      if (empty.length) await tx`delete from platform.profile_suggestion_batches where app_id=${app} and id in ${tx(empty)}
        and not exists(select 1 from platform.profile_suggestions s where s.batch_id=profile_suggestion_batches.id)`;
    });
  }
}
