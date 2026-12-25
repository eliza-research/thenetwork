import { isAppId, isCity, publicAppId, type AppId } from "../../core/src/types.ts";
import { createHash } from "node:crypto";
import { gatheringMaxCapacity, monthlyGatheringStaffAllowed } from "@thenetwork/core/rules/monthlyGathering";
import { gatheringInvitationReviewAllowed, gatheringSelectionInOrder, gatheringSelectionReplay } from "@thenetwork/core/rules/monthlyGatheringInvitationReview";
import { gatheringRsvpWindow } from "@thenetwork/core/rules/monthlyGatheringRsvp";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { allowed, rolesFor } from "@thenetwork/platform/staff";
import { STAFF_ROLES, type RoleGrant, type StaffRole, type StaffUser } from "@thenetwork/platform/staff-types";
import type { AppInfo } from "@thenetwork/platform/apps";
import { readCapped } from "@thenetwork/core/body";
import type { GatheringRsvpKey } from "./monthly-gathering-rsvp.ts";

type Recommendation = (tx: SQL, key: GatheringRsvpKey, capacity: number) => Promise<readonly string[]>;
interface GatheringInvitationReviewContext {
  app: AppInfo;
  city: string;
  staff: StaffUser;
  now: () => number;
  scoped: <T>(run: (tx: SQL) => Promise<T>) => Promise<T>;
  withRecommendation: <T>(run: (recommendation: Recommendation) => Promise<T>) => Promise<T>;
}

interface Gathering {
  status: string;
  revision: number;
  capacity: number;
  reviewed_at: Date | null;
  starts_at: Date;
  ends_at: Date;
}

interface RecordedReview {
  selection_hash: string;
  recipient_count: number;
  reviewed_at: Date;
  reviewed_by: string;
}

interface SnapshottedReviewContext {
  appId: AppId;
  city: string;
  staffId: string;
  auditRoles: StaffRole[];
  readNow: () => number | undefined;
  scoped: GatheringInvitationReviewContext["scoped"];
  withRecommendation: GatheringInvitationReviewContext["withRecommendation"];
}

const PATH = /^\/gatherings\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/invitations\/review$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const WHITESPACE = /\s/u;
const MAX_REVISION = 2_147_483_647;
const MAX_EPOCH_MS = 253_402_300_799_999;
const MAX_RECOMMENDATION_SCAN = 10_000;
const STAFF_ROLES_SET = new Set<StaffRole>(STAFF_ROLES);

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const validRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_REVISION;

const validMemberId = (value: unknown): value is string =>
  typeof value === "string" && MEMBER_ID.test(value);

const validStaffId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200 && !WHITESPACE.test(value) && !CONTROL_CHARS.test(value);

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

function snapshotReviewContext(raw: unknown): SnapshottedReviewContext | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const candidate = raw as GatheringInvitationReviewContext;
    const appObj = candidate.app;
    const cityRaw = candidate.city;
    const staff = snapshotStaffUser(candidate.staff);
    const nowFn = candidate.now;
    const scopedFn = candidate.scoped;
    const withRecommendationFn = candidate.withRecommendation;
    if (!appObj || typeof appObj !== "object" || Array.isArray(appObj)) return;
    const appId = appObj.id;
    if (typeof cityRaw !== "string" || !staff || typeof nowFn !== "function"
      || typeof scopedFn !== "function" || typeof withRecommendationFn !== "function") {
      return;
    }
    const city = cityRaw || "nyc";
    if (!isAppId(appId) || !monthlyGatheringStaffAllowed(true, isCity(city), allowed(staff, ["admin"], appId, "real"))) return;
    const auditRoles = [...rolesFor(staff, appId, "real")];
    return {
      appId,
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
      withRecommendation: <T>(run: (recommendation: Recommendation) => Promise<T>) => withRecommendationFn.call(raw, run) as Promise<T>,
    };
  } catch {
    return;
  }
}

function validScopedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hash !== "") return false;
    let seenApp = false;
    let seenCity = false;
    for (const [key, value] of parsed.searchParams) {
      if (key === "app") {
        if (seenApp || value !== "ntwrk") return false;
        seenApp = true;
      } else if (key === "city") {
        if (seenCity || value !== "nyc") return false;
        seenCity = true;
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function parseReview(body: unknown): { revision: number; memberIds: string[] } | undefined {
  try {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) return;
    if (Reflect.ownKeys(body).length !== 2) return;
    const revProp = readOwnDataProperty(body, "revision");
    const idsProp = readOwnDataProperty(body, "memberIds");
    if (!revProp || !idsProp || !validRevision(revProp.value)) return;
    const rawIds = idsProp.value;
    if (!Array.isArray(rawIds) || Object.getPrototypeOf(rawIds) !== Array.prototype) return;
    if (rawIds.length > gatheringMaxCapacity || Reflect.ownKeys(rawIds).length !== rawIds.length + 1) return;
    const memberIds: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rawIds.length; i++) {
      const itemProp = readOwnDataProperty(rawIds, i);
      if (!itemProp || !validMemberId(itemProp.value) || seen.has(itemProp.value)) return;
      seen.add(itemProp.value);
      memberIds.push(itemProp.value);
    }
    return { revision: revProp.value, memberIds };
  } catch {
    return;
  }
}

function snapshotRecommendationList(raw: unknown): string[] | undefined {
  try {
    if (!Array.isArray(raw) || raw.length > MAX_RECOMMENDATION_SCAN) return;
    const out: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < raw.length; i++) {
      if (!Object.hasOwn(raw, i)) return;
      const item = raw[i];
      if (!validMemberId(item) || seen.has(item)) return;
      seen.add(item);
      out.push(item);
    }
    return out;
  } catch {
    return;
  }
}

function response(body: object, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
const failure = (error: string, status: number) => response({ ok: false, error }, status);
const conflict = () => failure("gathering_invitation_review_conflict", 409);

function receipt(key: GatheringRsvpKey, stored: RecordedReview, reviewedAt: number, replayed: boolean) {
  return response({ ok: true, review: { ...key, count: stored.recipient_count, reviewedAt, reviewedBy: stored.reviewed_by }, replayed });
}

function futureApproved(event: Gathering, key: GatheringRsvpKey, now: number): boolean {
  const reviewedAt = event.reviewed_at === null ? 0 : readDateEpochMs(event.reviewed_at);
  const startsAt = readDateEpochMs(event.starts_at);
  const endsAt = readDateEpochMs(event.ends_at);
  if (reviewedAt === undefined || startsAt === undefined || endsAt === undefined || !validEpochMs(now)) return false;
  if (typeof event.capacity !== "number" || !Number.isSafeInteger(event.capacity) || event.capacity < 1 || event.capacity > gatheringMaxCapacity) {
    return false;
  }
  return gatheringRsvpWindow(event.status === "approved", event.revision === key.revision, false, reviewedAt, startsAt, endsAt, now, now);
}

async function recordGatheringInvitationReview(
  tx: SQL, ctx: SnapshottedReviewContext, key: GatheringRsvpKey, memberIds: readonly string[], recommendation: Recommendation,
): Promise<Response> {
  const app = ctx.appId;
  const [event] = await tx<Gathering[]>`select status,revision,capacity,reviewed_at,starts_at,ends_at
    from network.monthly_gatherings where app_id=${app} and city=${ctx.city} and id=${key.id} for update`;
  if (!event) return failure("not_found", 404);

  const hash = createHash("sha256").update(JSON.stringify(["monthly-gathering-invitation", publicAppId(app), key.id, key.revision, memberIds])).digest("hex");
  const [saved] = await tx<RecordedReview[]>`select selection_hash,recipient_count,reviewed_at,reviewed_by
    from network.monthly_gathering_invitation_reviews where app_id=${app} and gathering_id=${key.id} and revision=${key.revision}`;
  const replay = gatheringSelectionReplay(!!saved, saved?.selection_hash === hash);
  if (replay === "ConflictingGatheringReview") return conflict();
  if (replay === "ExactGatheringReview" && saved) {
    const savedAt = readDateEpochMs(saved.reviewed_at);
    if (savedAt === undefined || saved.recipient_count !== memberIds.length || !validStaffId(saved.reviewed_by)) return conflict();
    return receipt(key, saved, savedAt, true);
  }

  const checkedAt = ctx.readNow();
  if (checkedAt === undefined || !gatheringInvitationReviewAllowed(futureApproved(event, key, checkedAt), true, memberIds.length, event.capacity)) {
    return conflict();
  }
  if (memberIds.length) {
    const current = await tx<{ id: string }[]>`select id from network.members
      where app_id=${app} and home_city=${ctx.city} and account_status='active' and not opted_out
        and id=any(${tx.array([...memberIds], "TEXT")}) order by id for update`;
    if (current.length !== memberIds.length) return conflict();
  }
  let recommended: string[] = [];
  if (memberIds.length) {
    let rawRecommended: readonly string[];
    try {
      rawRecommended = await recommendation(tx, { id: key.id, revision: key.revision }, event.capacity);
    } catch {
      return failure("invitation_review_unavailable", 503);
    }
    const snappedRecommended = snapshotRecommendationList(rawRecommended);
    if (!snappedRecommended) return conflict();
    recommended = snappedRecommended;
  }
  const now = ctx.readNow();
  if (now === undefined || now < checkedAt) return conflict();
  if (!gatheringInvitationReviewAllowed(futureApproved(event, key, now), gatheringSelectionInOrder(recommended, [...memberIds]), memberIds.length, event.capacity)) {
    return conflict();
  }

  const [recorded] = await tx<RecordedReview[]>`insert into network.monthly_gathering_invitation_reviews
    (app_id,gathering_id,revision,selection_hash,recipient_count,reviewed_by,reviewed_at)
    values (${app},${key.id},${key.revision},${hash},${memberIds.length},${ctx.staffId},${new Date(now)})
    returning selection_hash,recipient_count,reviewed_by,reviewed_at`;
  const recordedAt = recorded ? readDateEpochMs(recorded.reviewed_at) : undefined;
  if (!recorded || recordedAt === undefined) return failure("invitation_review_unavailable", 503);
  if (memberIds.length) await tx`insert into network.monthly_gathering_invitees (app_id,gathering_id,revision,member_id,position)
    select ${app},${key.id}::uuid,${key.revision},selected.member_id,selected.position::int
    from unnest(${tx.array([...memberIds], "TEXT")}) with ordinality as selected(member_id,position)`;
  await tx`insert into network.staff_audit (at,actor,roles,action,target_type,target_id,mode,ok,detail,app_id)
    values (${new Date(now)},${ctx.staffId},${tx.array(ctx.auditRoles, "TEXT")},'approve_monthly_gathering_invitees','case',${key.id},'real',true,
      ${{ revision: key.revision, count: memberIds.length }}::jsonb,${app})`;
  return receipt(key, recorded, recordedAt, false);
}

export async function handleMonthlyGatheringInvitationReview(req: Request, path: string, ctx: GatheringInvitationReviewContext): Promise<Response | undefined> {
  if (typeof path !== "string") return;
  const matched = PATH.exec(path);
  if (!matched) return;
  const snap = snapshotReviewContext(ctx);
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
  if (method !== "POST") return failure("method_not_allowed", 405);
  if (typeof rawUrl !== "string" || !validScopedUrl(rawUrl)) return failure("invalid_request", 400);
  let body: unknown;
  try {
    const raw = await readCapped(req, 32_768);
    if (raw === "too_large") return failure("body_too_large", 413);
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return failure("invalid_request", 400);
  }
  const review = parseReview(body);
  if (!review) return failure("invalid_review", 400);
  const key = { id: matched[1]!, revision: review.revision };
  try {
    return await snap.withRecommendation(recommendation => {
      if (typeof recommendation !== "function") return Promise.resolve(failure("invitation_review_unavailable", 503));
      return snap.scoped(tx => recordGatheringInvitationReview(tx, snap, key, review.memberIds, recommendation));
    });
  } catch {
    return failure("invitation_review_unavailable", 503);
  }
}
