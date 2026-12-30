import { isAppId, isCity, publicAppId } from "../../core/src/types.ts";
import { createHash, randomUUID } from "node:crypto";
import { monthlyGatheringStaffAllowed } from "@thenetwork/core/rules/monthlyGathering";
import { gatheringGroupingApprovalCurrent, gatheringGroupingCanSeat, gatheringGroupingReviewAllowed, gatheringGroupingSizeAllowed } from "@thenetwork/core/rules/monthlyGatheringGrouping";
import { gatheringRsvpRosterAllowed } from "@thenetwork/core/rules/monthlyGatheringRsvp";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { allowed, rolesFor } from "@thenetwork/platform/staff";
import { STAFF_ROLES, type RoleGrant, type StaffRole, type StaffUser } from "@thenetwork/platform/staff-types";
import type { Accounts } from "@thenetwork/platform/accounts";
import type { AppInfo, JoinMode } from "@thenetwork/platform/apps";
import { readCapped } from "@thenetwork/core/body";
import { gatheringRsvpRoster, type GatheringRsvpKey } from "./monthly-gathering-rsvp.ts";

export interface GatheringGroupingEvidence {
  members: readonly string[];
  pairs: readonly { first: string; second: string; value: number }[];
}
type ReadEvidence = (members: readonly string[], now: number) => GatheringGroupingEvidence;
type GroupingAccounts = Pick<Accounts, "activeMembership" | "lowestAge">;
interface GroupingContext {
  app: AppInfo;
  city: string;
  staff: StaffUser;
  now: () => number;
  scoped: <T>(run: (tx: SQL) => Promise<T>) => Promise<T>;
  accountsFor: (tx: SQL) => GroupingAccounts;
  withGroupingEvidence: <T>(run: (read: ReadEvidence) => Promise<T>) => Promise<T>;
}
interface Gathering {
  status: string;
  revision: number;
  reviewed_at: Date | null;
  starts_at: Date;
  ends_at: Date;
}
interface GroupingReview {
  review_id: string;
  fingerprint: string;
  group_count: number;
  member_count: number;
  reviewed_at: Date;
}
interface SnapshottedGroupingContext {
  app: AppInfo;
  city: string;
  staffId: string;
  auditRoles: StaffRole[];
  readNow: () => number | undefined;
  scoped: GroupingContext["scoped"];
  accountsFor: (tx: SQL) => GroupingAccounts | undefined;
  withGroupingEvidence: GroupingContext["withGroupingEvidence"];
}

const PATH = /^\/gatherings\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/grouping(?:\/(review))?$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const WHITESPACE = /\s/u;
const MAX_REVISION = 2_147_483_647;
const MAX_EPOCH_MS = 253_402_300_799_999;
const MAX_EVIDENCE_MEMBERS = 10_000;
const MAX_EVIDENCE_PAIRS = 200_000;
const STAFF_ROLES_SET = new Set<StaffRole>(STAFF_ROLES);
const JOIN_MODES: Record<JoinMode, true> = { invite: true, open: true, waitlist: true };

const validJoinMode = (value: unknown): value is JoinMode =>
  typeof value === "string" && Object.hasOwn(JOIN_MODES, value);

const compareIds = (first: string, second: string) => first < second ? -1 : first === second ? 0 : 1;
const revisionAllowed = (revision: unknown): revision is number =>
  typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 1 && revision <= MAX_REVISION;
const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;
const validMemberId = (value: unknown): value is string =>
  typeof value === "string" && MEMBER_ID.test(value);
const validStaffId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200 && !WHITESPACE.test(value) && !CONTROL_CHARS.test(value);
const validTextToken = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim() && !CONTROL_CHARS.test(value);

class GroupingUnavailableError extends Error {}

function readDateEpochMs(value: unknown): number | undefined {
  try {
    if (!(value instanceof Date)) return;
    const ms = value.getTime();
    return validEpochMs(ms) ? ms : undefined;
  } catch {
    return;
  }
}

function readOwnDataProperty(target: object, key: PropertyKey): { ok: true; value: unknown } | undefined {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (!desc || !Object.hasOwn(desc, "value")) return;
  return { ok: true, value: desc.value };
}

function snapshotNtwrkApp(raw: unknown): AppInfo | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const candidate = raw as AppInfo;
    const id = candidate.id;
    const name = candidate.name;
    const domain = candidate.domain;
    const joinMode = candidate.joinMode;
    const minJoinAge = candidate.minJoinAge;
    const minMatchAge = candidate.minMatchAge;
    const brand = candidate.brand;
    const consent = candidate.consent;
    if (!isAppId(id) || !validTextToken(name, 128) || !validTextToken(domain, 128)
      || !validJoinMode(joinMode)
      || typeof minJoinAge !== "number" || !Number.isSafeInteger(minJoinAge) || minJoinAge < 13
      || typeof minMatchAge !== "number" || !Number.isSafeInteger(minMatchAge) || minMatchAge < 18
      || !brand || typeof brand !== "object" || !consent || typeof consent !== "object") {
      return;
    }
    return { id, name, domain, joinMode, minJoinAge, minMatchAge, brand, consent };
  } catch {
    return;
  }
}

function snapshotStaffUser(raw: unknown): StaffUser | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const candidate = raw as StaffUser;
    const id = candidate.id;
    const via = candidate.via;
    const rolesRaw = candidate.roles;
    const grantsRaw = candidate.grants;
    if (!validStaffId(id) || (via !== "token" && via !== "sso") || !Array.isArray(rolesRaw)) return;
    const roles: StaffRole[] = [];
    for (let i = 0; i < rolesRaw.length; i++) {
      if (!Object.hasOwn(rolesRaw, i)) return;
      const role = rolesRaw[i];
      if (typeof role !== "string" || !STAFF_ROLES_SET.has(role as StaffRole)) return;
      roles.push(role as StaffRole);
    }
    const grants: RoleGrant[] = [];
    if (grantsRaw !== undefined) {
      if (!Array.isArray(grantsRaw)) return;
      for (let i = 0; i < grantsRaw.length; i++) {
        if (!Object.hasOwn(grantsRaw, i)) return;
        const entry = grantsRaw[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
        const role = entry.role;
        const app = entry.app;
        if (typeof role !== "string" || !STAFF_ROLES_SET.has(role as StaffRole)
          || typeof app !== "string" || app.length === 0 || app.length > 64 || WHITESPACE.test(app) || CONTROL_CHARS.test(app)) {
          return;
        }
        grants.push({ role: role as StaffRole, app });
      }
    } else {
      for (const role of roles) grants.push({ role, app: "*" });
    }
    return { id, roles, grants, via };
  } catch {
    return;
  }
}

function snapshotAccounts(raw: unknown): GroupingAccounts | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const candidate = raw as GroupingAccounts;
    const activeMembership = candidate.activeMembership;
    const lowestAge = candidate.lowestAge;
    if (typeof activeMembership !== "function" || typeof lowestAge !== "function") return;
    return {
      activeMembership: (app, who) => activeMembership.call(raw, app, who),
      lowestAge: (e164, person) => lowestAge.call(raw, e164, person),
    };
  } catch {
    return;
  }
}

function snapshotGroupingContext(raw: unknown): SnapshottedGroupingContext | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const candidate = raw as GroupingContext;
    const app = snapshotNtwrkApp(candidate.app);
    const cityRaw = candidate.city;
    const staff = snapshotStaffUser(candidate.staff);
    const nowFn = candidate.now;
    const scopedFn = candidate.scoped;
    const accountsForFn = candidate.accountsFor;
    const withGroupingEvidenceFn = candidate.withGroupingEvidence;
    if (!app || typeof cityRaw !== "string" || !staff || typeof nowFn !== "function"
      || typeof scopedFn !== "function" || typeof accountsForFn !== "function" || typeof withGroupingEvidenceFn !== "function") {
      return;
    }
    const city = cityRaw || "nyc";
    if (!monthlyGatheringStaffAllowed(isAppId(app.id), isCity(city), allowed(staff, ["admin"], app.id, "real"))) return;
    const auditRoles = [...rolesFor(staff, app.id, "real")];
    return {
      app,
      city,
      staffId: staff.id,
      auditRoles,
      readNow: () => {
        try {
          const value = nowFn.call(raw);
          return validEpochMs(value) ? value : undefined;
        } catch {
          return;
        }
      },
      scoped: <T>(run: (tx: SQL) => Promise<T>) => scopedFn.call(raw, run) as Promise<T>,
      accountsFor: tx => {
        try {
          return snapshotAccounts(accountsForFn.call(raw, tx));
        } catch {
          return;
        }
      },
      withGroupingEvidence: <T>(run: (read: ReadEvidence) => Promise<T>) => withGroupingEvidenceFn.call(raw, run) as Promise<T>,
    };
  } catch {
    return;
  }
}

function snapshotGroupingEvidence(raw: unknown): GatheringGroupingEvidence | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const candidate = raw as GatheringGroupingEvidence;
    const rawMembers = candidate.members;
    const rawPairs = candidate.pairs;
    if (!Array.isArray(rawMembers) || rawMembers.length > MAX_EVIDENCE_MEMBERS
      || !Array.isArray(rawPairs) || rawPairs.length > MAX_EVIDENCE_PAIRS) {
      return;
    }
    const members: string[] = [];
    for (let i = 0; i < rawMembers.length; i++) {
      if (!Object.hasOwn(rawMembers, i)) return;
      const memberId = rawMembers[i];
      if (!validMemberId(memberId)) return;
      members.push(memberId);
    }
    const pairs: { first: string; second: string; value: number }[] = [];
    for (let i = 0; i < rawPairs.length; i++) {
      if (!Object.hasOwn(rawPairs, i)) return;
      const entry = rawPairs[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const first = entry.first;
      const second = entry.second;
      const value = entry.value;
      if (!validMemberId(first) || !validMemberId(second) || typeof value !== "number") return;
      pairs.push({ first, second, value });
    }
    return { members, pairs };
  } catch {
    return;
  }
}

function parseScopedUrl(rawUrl: string, allowRevision: boolean): URL | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hash !== "") return;
    let seenApp = false;
    let seenCity = false;
    for (const [key, value] of parsed.searchParams) {
      if (key === "app") {
        if (seenApp || value !== "ntwrk") return;
        seenApp = true;
      } else if (key === "city") {
        if (seenCity || value !== "nyc") return;
        seenCity = true;
      } else if (allowRevision && key === "revision") {
        continue;
      } else {
        return;
      }
    }
    return parsed;
  } catch {
    return;
  }
}

function parseGroupingReview(body: unknown): { revision: number; fingerprint: string } | undefined {
  try {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) return;
    if (Reflect.ownKeys(body).length !== 2) return;
    const revProp = readOwnDataProperty(body, "revision");
    const fpProp = readOwnDataProperty(body, "fingerprint");
    if (!revProp || !fpProp || !revisionAllowed(revProp.value)
      || typeof fpProp.value !== "string" || !FINGERPRINT.test(fpProp.value)) {
      return;
    }
    return { revision: revProp.value, fingerprint: fpProp.value };
  } catch {
    return;
  }
}

function suggestGroups(roster: readonly string[], evidence: GatheringGroupingEvidence): string[][] {
  const admitted = new Set(evidence.members);
  const uniqueRoster = [...new Set(roster.filter(validMemberId))];
  const members = uniqueRoster.filter(id => admitted.has(id)).sort(compareIds);
  const weights = new Map(members.map(id => [id, new Map<string, number>()]));
  for (const { first, second, value } of evidence.pairs) {
    if (first === second || !weights.has(first) || !weights.has(second) || !Number.isFinite(value) || value < 0) continue;
    const normalized = value === 0 ? 0 : value;
    const existing = weights.get(first)!.get(second);
    const weight = existing === undefined ? normalized : Math.min(existing, normalized);
    weights.get(first)!.set(second, weight);
    weights.get(second)!.set(first, weight);
  }
  const unseated = new Set(members);
  const groups: string[][] = [];
  const seeds = [...members].sort((first, second) => weights.get(first)!.size - weights.get(second)!.size || compareIds(first, second));
  for (const seed of seeds) {
    if (!unseated.has(seed)) continue;
    const edges = weights.get(seed)!;
    const peers = members.filter(id => gatheringGroupingCanSeat(weights.has(id), edges.has(id), !unseated.has(id), 1));
    let best: { group: string[]; lowest: number; total: number } | undefined;
    for (let i = 0; i < peers.length; i++) for (let j = i + 1; j < peers.length; j++) {
      const first = peers[i]!, second = peers[j]!;
      const together = weights.get(first)!.get(second);
      if (!gatheringGroupingCanSeat(weights.has(second), together !== undefined, !unseated.has(second), 2) || together === undefined) continue;
      const seedFirst = edges.get(first)!, seedSecond = edges.get(second)!;
      const lowest = Math.min(seedFirst, seedSecond, together);
      const total = seedFirst + seedSecond + together;
      if (!best || lowest > best.lowest || (lowest === best.lowest && total > best.total)) {
        best = { group: [seed, first, second], lowest, total };
      }
    }
    if (!best) continue;
    groups.push(best.group);
    for (const id of best.group) unseated.delete(id);
  }
  for (const id of unseated) {
    const edges = weights.get(id)!;
    let best: string[] | undefined;
    let bestValue = -1;
    for (const group of groups) {
      if (!gatheringGroupingCanSeat(weights.has(id), group.every(peer => edges.has(peer)), !unseated.has(id), group.length)) continue;
      const value = Math.min(...group.map(peer => edges.get(peer)!));
      if (!best || group.length < best.length || (group.length === best.length && value > bestValue)) {
        best = group;
        bestValue = value;
      }
    }
    if (best) {
      best.push(id);
      unseated.delete(id);
    }
  }
  return groups.filter(group => gatheringGroupingSizeAllowed(group.length)).map(group => group.sort(compareIds))
    .sort((first, second) => compareIds(first[0]!, second[0]!));
}

function response(body: object, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
const failure = (error: string, status: number) => response({ ok: false, error }, status);

function openGathering(event: Gathering, key: GatheringRsvpKey, now: number): boolean {
  const reviewedAt = event.reviewed_at === null ? 0 : readDateEpochMs(event.reviewed_at);
  const endsAt = readDateEpochMs(event.ends_at);
  if (reviewedAt === undefined || endsAt === undefined || !validEpochMs(now)) return false;
  return gatheringRsvpRosterAllowed(event.status === "approved", event.revision === key.revision, reviewedAt, endsAt, now);
}

function receipt(key: GatheringRsvpKey, review: GroupingReview, reviewedAt: number, replayed: boolean) {
  return response({ ok: true, review: { ...key, reviewId: review.review_id, fingerprint: review.fingerprint,
    groupCount: review.group_count, memberCount: review.member_count, reviewedAt }, replayed });
}

async function auditGrouping(tx: SQL, ctx: SnapshottedGroupingContext, key: GatheringRsvpKey, action: "read_monthly_gathering_grouping" | "approve_monthly_gathering_grouping",
  groupCount: number, memberCount: number, now: number) {
  await tx`insert into network.staff_audit (at,actor,roles,action,target_type,target_id,mode,ok,detail,app_id)
    values (${new Date(now)},${ctx.staffId},${tx.array(ctx.auditRoles, "TEXT")},${action},'case',${key.id},'real',true,
      ${{ revision: key.revision, groupCount, memberCount }}::jsonb,${ctx.app.id})`;
}

async function reviewGrouping(tx: SQL, ctx: SnapshottedGroupingContext, key: GatheringRsvpKey, readEvidence: ReadEvidence, submitted?: string): Promise<Response> {
  const app = ctx.app.id;
  const [event] = await tx<Gathering[]>`select status,revision,reviewed_at,starts_at,ends_at
    from network.monthly_gatherings where app_id=${app} and city=${ctx.city} and id=${key.id} for update`;
  const checkedAt = ctx.readNow();
  if (!event || checkedAt === undefined || !openGathering(event, key, checkedAt)) return failure("not_found", 404);
  const accounts = ctx.accountsFor(tx);
  if (!accounts) throw new GroupingUnavailableError();
  const roster = await gatheringRsvpRoster(tx, accounts, ctx.app, key, checkedAt, submitted !== undefined);
  if (!roster) return failure("not_found", 404);
  const willing = [...new Set(roster.filter(member => member.grouping && validMemberId(member.memberId)).map(member => member.memberId))];
  let snappedEvidence: GatheringGroupingEvidence | undefined;
  try {
    snappedEvidence = snapshotGroupingEvidence(readEvidence([...willing], checkedAt));
  } catch {
    throw new GroupingUnavailableError();
  }
  if (!snappedEvidence) throw new GroupingUnavailableError();
  const groups = suggestGroups(willing, snappedEvidence);
  const memberCount = groups.reduce((sum, group) => sum + group.length, 0);
  const fingerprint = createHash("sha256").update(JSON.stringify(["monthly-gathering-grouping", publicAppId(app), ctx.city, key.id, key.revision, groups])).digest("hex");
  const [approved] = await tx<(GroupingReview & { stored_count: number })[]>`select review.*,
    (select count(*)::int from network.monthly_gathering_group_members member
      where member.app_id=review.app_id and member.gathering_id=review.gathering_id and member.revision=review.revision and member.review_id=review.review_id) as stored_count
    from network.monthly_gathering_grouping_reviews review where review.app_id=${app} and review.gathering_id=${key.id}
      and review.revision=${key.revision} and review.superseded_at is null`;
  const complete = !!approved && approved.group_count === groups.length && approved.member_count === memberCount && approved.stored_count === memberCount;
  const current = gatheringGroupingApprovalCurrent(!!approved, approved?.fingerprint === fingerprint, complete);
  const now = ctx.readNow();
  if (submitted === undefined) {
    if (now === undefined || now < checkedAt || !openGathering(event, key, now)) return failure("not_found", 404);
    await auditGrouping(tx, ctx, key, "read_monthly_gathering_grouping", groups.length, memberCount, now);
    return response({ ok: true, ...key, fingerprint, groups, approved: current });
  }
  const startsAt = readDateEpochMs(event.starts_at);
  const approvedAt = approved ? readDateEpochMs(approved.reviewed_at) : undefined;
  if (
    now === undefined
    || now < checkedAt
    || startsAt === undefined
    || (approved !== undefined && approvedAt === undefined)
    || !gatheringGroupingReviewAllowed(openGathering(event, key, now), now < startsAt, submitted === fingerprint, groups.length > 0)
  ) {
    return failure("gathering_grouping_review_conflict", 409);
  }
  if (current && approved && approvedAt !== undefined) return receipt(key, approved, approvedAt, true);
  if (approved && approvedAt !== undefined && now < approvedAt) {
    return failure("gathering_grouping_review_conflict", 409);
  }
  if (approved) await tx`update network.monthly_gathering_grouping_reviews set superseded_at=${new Date(now)}
    where app_id=${app} and gathering_id=${key.id} and revision=${key.revision} and review_id=${approved.review_id}`;

  const reviewId = randomUUID();
  const [recorded] = await tx<GroupingReview[]>`insert into network.monthly_gathering_grouping_reviews
    (app_id,gathering_id,revision,review_id,fingerprint,group_count,member_count,reviewed_by,reviewed_at)
    values (${app},${key.id},${key.revision},${reviewId},${fingerprint},${groups.length},${memberCount},${ctx.staffId},${new Date(now)})
    returning review_id,fingerprint,group_count,member_count,reviewed_at`;
  const recordedAt = recorded ? readDateEpochMs(recorded.reviewed_at) : undefined;
  if (!recorded || recordedAt === undefined) throw new GroupingUnavailableError();
  const seats = groups.flatMap((group, index) => group.map(member_id => ({ member_id, group_no: index + 1 })));
  await tx`insert into network.monthly_gathering_group_members (app_id,gathering_id,revision,review_id,group_no,member_id)
    select ${app},${key.id}::uuid,${key.revision},${reviewId}::uuid,seat.group_no,seat.member_id
    from jsonb_to_recordset(${tx.json(seats)}::jsonb) as seat(group_no integer,member_id text)`;
  await auditGrouping(tx, ctx, key, "approve_monthly_gathering_grouping", groups.length, memberCount, now);
  return receipt(key, recorded, recordedAt, false);
}

export async function handleMonthlyGatheringGrouping(req: Request, path: string, ctx: GroupingContext): Promise<Response | undefined> {
  if (typeof path !== "string") return;
  const match = PATH.exec(path);
  if (!match) return;
  const snap = snapshotGroupingContext(ctx);
  if (!snap) return failure("forbidden", 403);
  let method: string;
  let rawUrl: string;
  try {
    if (!req || typeof req !== "object") return failure("invalid_request", 400);
    method = req.method;
    rawUrl = req.url;
  } catch {
    return failure("invalid_request", 400);
  }
  const id = match[1]!;
  if (!match[2]) {
    if (method !== "GET") return failure("method_not_allowed", 405);
    if (typeof rawUrl !== "string") return failure("invalid_request", 400);
    const parsedUrl = parseScopedUrl(rawUrl, true);
    if (!parsedUrl) return failure("invalid_request", 400);
    const revisions = parsedUrl.searchParams.getAll("revision");
    const revision = Number(revisions[0]);
    if (revisions.length !== 1 || !/^[1-9][0-9]*$/.test(revisions[0]!) || !revisionAllowed(revision)) return failure("invalid_revision", 400);
    try {
      return await snap.withGroupingEvidence(read => {
        if (typeof read !== "function") throw new GroupingUnavailableError();
        return snap.scoped(tx => reviewGrouping(tx, snap, { id, revision }, read));
      });
    } catch {
      return failure("grouping_unavailable", 503);
    }
  }
  if (method !== "POST") return failure("method_not_allowed", 405);
  if (typeof rawUrl !== "string" || !parseScopedUrl(rawUrl, false)) return failure("invalid_request", 400);
  let body: unknown;
  try {
    const raw = await readCapped(req, 1024);
    if (raw === "too_large") return failure("body_too_large", 413);
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return failure("invalid_request", 400);
  }
  const parsed = parseGroupingReview(body);
  if (!parsed) return failure("invalid_review", 400);
  try {
    return await snap.withGroupingEvidence(read => {
      if (typeof read !== "function") throw new GroupingUnavailableError();
      return snap.scoped(tx => reviewGrouping(tx, snap, { id, revision: parsed.revision }, read, parsed.fingerprint));
    });
  } catch {
    return failure("grouping_unavailable", 503);
  }
}
