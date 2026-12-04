import { createHash, randomUUID } from "node:crypto";
import {
  checkChildcareOrRideshareBoundary,
  checkExchangeContraband,
  checkFhaCompliance,
  earliestDayKeyOf,
  exchangeAgeAllowed,
  exchangeGenderPrefAllowed,
  exchangeListingAllowedForTier,
  exchangePriceAllowed,
  exchangeRenewalAllowed,
  exchangeSidesCompatible,
  exchangeSubCategoryRefused,
  toSpecExchangeCategory,
  toSpecExchangeMode,
  toSpecExchangeSide,
  toSpecExchangeSubCategory,
  validAge,
  type City,
  type ExchangeCategory,
  type ExchangeItem,
  type ExchangeItemStatus,
  type ExchangeMode,
  type ExchangeSide,
  type ExchangeSubCategory,
  type MemberId,
} from "@thenetwork/core";
import { memberQualityBand, type QualityBand } from "../../core/src/generated/qualityAndLeague.ts";
import { ageOnDay, signupAgeAt } from "../../core/src/generated/memberAge.ts";
import { allowed, rolesFor } from "../../../apps/observatory/src/staff.ts";
import type { StaffRole, StaffUser } from "../../../apps/observatory/src/types.ts";
import { standingIntentRecheckDue } from "../../core/src/generated/standingIntent.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { isVoipLineType } from "../../platform/src/accounts.ts";
import type { AppId } from "../../platform/src/apps.ts";
import { readCapped } from "../../platform/src/body.ts";
import { currentStaffHold } from "./staff-safety-holds.ts";
import type { BoundedHomeHelpVenue, HomeHelpVenueActor, HomeHelpVenueVersion } from "../src/bounded-home-help-venue.ts";
import {
  defaultExchangeTtlMs,
  newExchangeRef,
  requiresPrivateAddressVault,
  type ParsedExchangeDraft,
} from "../src/exchange.ts";

interface ExchangeItemRow {
  id: string;
  ref: string;
  app_id: "ntwrk";
  member_id: string;
  side: ExchangeSide;
  category: ExchangeCategory;
  sub_category: ExchangeSubCategory;
  mode: ExchangeMode;
  title: string;
  summary: string;
  city: City;
  neighborhood: string | null;
  price_cents: number | null;
  tags: string[];
  shared_roommate_gender_pref: string | null;
  status: ExchangeItemStatus;
  renewal_count: number;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

function rowToExchangeItem(row: ExchangeItemRow): ExchangeItem {
  return {
    id: row.id,
    ref: row.ref,
    appId: row.app_id,
    memberId: row.member_id,
    side: row.side,
    category: row.category,
    subCategory: row.sub_category,
    mode: row.mode,
    title: row.title,
    summary: row.summary,
    city: row.city,
    ...(row.neighborhood ? { neighborhood: row.neighborhood } : {}),
    priceCents: row.price_cents,
    tags: [...row.tags],
    sharedRoommateGenderPref: row.shared_roommate_gender_pref,
    status: row.status,
    renewalCount: row.renewal_count,
    expiresAt: row.expires_at.getTime(),
    createdAt: row.created_at.getTime(),
    updatedAt: row.updated_at.getTime(),
  };
}

export interface CreateExchangeItemInput {
  readonly id?: string;
  readonly ref?: string;
  readonly memberId: MemberId;
  readonly memberAge: number;
  readonly qualityBand: QualityBand;
  readonly draft: ParsedExchangeDraft;
  readonly status?: "draft" | "active";
  readonly now: number;
}

export type CreateExchangeItemResult =
  | { readonly ok: true; readonly item: ExchangeItem }
  | { readonly ok: false; readonly reason: string; readonly violations?: readonly string[] };

export async function countActiveExchangeItems(tx: SQL, memberId: MemberId): Promise<number> {
  const [row] = await tx<{ cnt: number }[]>`
    select count(*)::int as cnt
    from network.exchange_items
    where app_id = 'ntwrk' and member_id = ${memberId} and status = 'active'
  `;
  return row?.cnt ?? 0;
}

const VALID_EXCHANGE_SUB_CATEGORIES = new Set<string>([
  "housing_apt",
  "housing_room_shared",
  "housing_roommate_search",
  "housing_sublet",
  "housing_swap",
  "housing_parking",
  "items_general",
  "items_free",
  "items_tickets",
  "services_general",
  "rentals_gear",
  "rentals_space",
  "community_adult",
  "childcare_refused",
  "rideshare_refused",
]);

export async function createExchangeItem(
  tx: SQL,
  input: CreateExchangeItemInput,
): Promise<CreateExchangeItemResult> {
  const { draft } = input;
  if (!exchangeAgeAllowed(input.memberAge)) {
    return { ok: false, reason: "adults_only" };
  }
  if (!VALID_EXCHANGE_SUB_CATEGORIES.has(draft.subCategory)) {
    return { ok: false, reason: "invalid_sub_category" };
  }
  if (exchangeSubCategoryRefused(toSpecExchangeSubCategory(draft.subCategory))) {
    return { ok: false, reason: "sub_category_refused" };
  }
  const boundary = checkChildcareOrRideshareBoundary(`${draft.title}\n${draft.summary}`, draft.city);
  if (boundary.blocked) {
    return { ok: false, reason: boundary.subCategory };
  }
  const contraband = checkExchangeContraband(`${draft.title}\n${draft.summary}`);
  if (!contraband.ok) {
    return { ok: false, reason: "contraband", violations: contraband.reasons };
  }
  if (draft.category === "housing") {
    const fha = checkFhaCompliance(`${draft.title}\n${draft.summary}`, draft.subCategory);
    if (!fha.ok) {
      return { ok: false, reason: "fha_violation", violations: fha.violations };
    }
  }
  if (
    draft.sharedRoommateGenderPref !== null &&
    !exchangeGenderPrefAllowed(toSpecExchangeSubCategory(draft.subCategory))
  ) {
    return { ok: false, reason: "gender_pref_not_allowed" };
  }
  const effectivePrice = draft.priceCents ?? 0;
  if (!exchangePriceAllowed(toSpecExchangeMode(draft.mode), effectivePrice)) {
    return { ok: false, reason: "price_invalid" };
  }

  await tx`select pg_advisory_xact_lock(hashtext(${`exchange:${input.memberId}`}))`;
  const activeCount = await countActiveExchangeItems(tx, input.memberId);
  if (
    !exchangeListingAllowedForTier(
      input.qualityBand,
      effectivePrice,
      toSpecExchangeCategory(draft.category),
      activeCount,
    )
  ) {
    return { ok: false, reason: "tier_limit_or_category_blocked" };
  }

  const id = input.id ?? randomUUID();
  const ref = input.ref ?? newExchangeRef();
  const status = input.status ?? "active";
  const ttlMs = draft.ttlMs > 0 ? draft.ttlMs : defaultExchangeTtlMs(draft.subCategory, draft.mode);
  const nowDate = new Date(input.now);
  const expiresAt = new Date(input.now + ttlMs);
  const tags = [...new Set(draft.tags)].slice(0, 10);

  const [row] = await tx<ExchangeItemRow[]>`
    insert into network.exchange_items (
      id, ref, app_id, member_id, side, category, sub_category, mode,
      title, summary, city, neighborhood, price_cents, tags,
      shared_roommate_gender_pref, status, renewal_count, expires_at, created_at, updated_at
    ) values (
      ${id}::uuid, ${ref}, 'ntwrk', ${input.memberId}, ${draft.side}, ${draft.category},
      ${draft.subCategory}, ${draft.mode}, ${draft.title}, ${draft.summary}, ${draft.city},
      ${draft.neighborhood ?? null}, ${draft.priceCents}, ${tx.array(tags, "TEXT")},
      ${draft.sharedRoommateGenderPref}, ${status}, 0, ${expiresAt}, ${nowDate}, ${nowDate}
    )
    returning *
  `;
  if (!row) return { ok: false, reason: "insert_failed" };
  return { ok: true, item: rowToExchangeItem(row) };
}

export async function getExchangeItem(tx: SQL, id: string): Promise<ExchangeItem | undefined> {
  const [row] = await tx<ExchangeItemRow[]>`
    select * from network.exchange_items where app_id = 'ntwrk' and id = ${id}::uuid
  `;
  return row ? rowToExchangeItem(row) : undefined;
}

export async function getExchangeItemByRef(
  tx: SQL,
  ref: string,
  memberId?: MemberId,
): Promise<ExchangeItem | undefined> {
  const [row] = memberId
    ? await tx<ExchangeItemRow[]>`
        select * from network.exchange_items
        where app_id = 'ntwrk' and ref = ${ref} and member_id = ${memberId}
      `
    : await tx<ExchangeItemRow[]>`
        select * from network.exchange_items
        where app_id = 'ntwrk' and ref = ${ref}
      `;
  return row ? rowToExchangeItem(row) : undefined;
}

export async function listMemberExchangeItems(
  tx: SQL,
  memberId: MemberId,
  includeClosed = false,
): Promise<ExchangeItem[]> {
  const rows = includeClosed
    ? await tx<ExchangeItemRow[]>`
        select * from network.exchange_items
        where app_id = 'ntwrk' and member_id = ${memberId}
        order by created_at desc, id asc
      `
    : await tx<ExchangeItemRow[]>`
        select * from network.exchange_items
        where app_id = 'ntwrk' and member_id = ${memberId}
          and status in ('draft', 'active', 'paused', 'matched')
        order by created_at desc, id asc
      `;
  return rows.map(rowToExchangeItem);
}

export async function listActiveExchangeItemsForCity(
  tx: SQL,
  city: City,
  now: number,
  opts: { category?: ExchangeCategory; side?: ExchangeSide; limit?: number } = {},
): Promise<ExchangeItem[]> {
  const limit = Math.max(1, Math.min(500, Math.round(opts.limit ?? 200)));
  const rows = await tx<ExchangeItemRow[]>`
    select * from network.exchange_items
    where app_id = 'ntwrk'
      and city = ${city}
      and status = 'active'
      and expires_at > ${new Date(now)}
      ${opts.category ? tx`and category = ${opts.category}` : tx``}
      ${opts.side ? tx`and side = ${opts.side}` : tx``}
    order by created_at desc, id asc
    limit ${limit}
  `;
  return rows.map(rowToExchangeItem);
}

function isMissingOptionalExchangeTable(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "42P01" || code === "42703";
}

export async function resolveMemberQualityBand(tx: SQL, memberId: MemberId): Promise<QualityBand> {
  const [row] = await tx<{
    quarantined: boolean;
    safety_held: boolean;
    restricted: boolean;
    profile_line_type: string | null;
    phone_line_type: string | null;
    hype_pitch: boolean;
    self_promo_count: number;
  }[]>`
    select
      coalesce(
        m.person_id is not null and exists(
          select 1 from platform.person_safety_quarantine q
          where q.person_id = m.person_id::text and q.active = true and q.cleared_at is null
        ),
        false
      ) as quarantined,
      coalesce(
        m.person_id is not null and exists(
          select 1 from platform.staff_safety_holds h
          where h.person_id = m.person_id
            and (h.app_id is null or h.app_id = 'ntwrk')
            and not ('ntwrk' = any(h.released_apps))
        ),
        false
      ) as safety_held,
      coalesce(m.account_status = 'restricted', false) as restricted,
      (
        select ms.profile->>'phoneLineType'
        from platform.memberships ms
        where ms.person_id = m.person_id and ms.app_id = m.app_id and ms.member_id = m.id
        limit 1
      ) as profile_line_type,
      (
        select ph.line_type
        from platform.phone_identities ph
        where ph.person_id = m.person_id and ph.hold is null and ph.line_type is not null
        order by ph.verified_at desc, ph.e164
        limit 1
      ) as phone_line_type,
      exists(
        select 1 from network.facets f
        where f.app_id = 'ntwrk' and f.member_id = m.id
          and (f.tags @> array['hv:hype:pitch']::text[] or f.value ilike '%hv:hype:pitch%')
      ) as hype_pitch,
      coalesce((
        select count(distinct s.reporter_hash)::int
        from platform.person_boundary_signals s
        left join platform.people p on p.id = m.person_id
        where s.kind = 'self_promotion'
          and (s.subject_person_id = m.person_id::text or (p.phone_hash is not null and s.subject_phone_hash = p.phone_hash))
      ), 0) as self_promo_count
    from network.members m
    where m.app_id = 'ntwrk' and m.id = ${memberId}
    limit 1
  `;
  if (!row) return "Q1Probationary";
  const voip = isVoipLineType(row.profile_line_type) || isVoipLineType(row.phone_line_type);
  const sybilOrQuarantine = row.quarantined || row.safety_held || row.restricted;
  if (sybilOrQuarantine || voip) {
    return memberQualityBand(5, 10, 15, 5, voip, sybilOrQuarantine, false, false);
  }
  if (row.hype_pitch || row.self_promo_count > 0) {
    return memberQualityBand(20, 15, 18, 10, false, false, false, true);
  }
  return "Q2Standard";
}

export const resolveExchangeMemberQualityBand = resolveMemberQualityBand;

/**
 * Check person-level safety holds, active safety quarantine, and open minor signals before
 * allowing Local Exchange creation, renewal, or status changes.
 */
export async function exchangeMemberSafetyProblem(
  tx: SQL,
  personId: string | null,
): Promise<"safety_held" | "quarantined" | "minor_signal" | undefined> {
  if (!personId) return undefined;
  try {
    const hold = await currentStaffHold(tx, "ntwrk", personId);
    if (hold.local || hold.global) return "safety_held";
  } catch (err) {
    if (!isMissingOptionalExchangeTable(err)) throw err;
  }
  try {
    const [q] = await tx<{ hit: number }[]>`
      select 1 as hit from platform.person_safety_quarantine
      where person_id = ${personId} and active = true and cleared_at is null
      limit 1
    `;
    if (q) return "quarantined";
  } catch (err) {
    if (!isMissingOptionalExchangeTable(err)) throw err;
  }
  try {
    const [minorSignal] = await tx<{ hit: number }[]>`
      select 1 as hit from platform.person_minor_signals
      where person_id = ${personId}::uuid
      limit 1
    `;
    if (minorSignal) return "minor_signal";
  } catch (err) {
    if (!isMissingOptionalExchangeTable(err)) throw err;
  }
  return undefined;
}

export async function updateExchangeItemStatus(
  tx: SQL,
  ref: string,
  memberId: MemberId,
  nextStatus: Extract<ExchangeItemStatus, "active" | "paused" | "closed" | "fulfilled">,
  now: number,
  qualityBand: QualityBand = "Q2Standard",
): Promise<{ ok: true; item: ExchangeItem } | { ok: false; reason: string }> {
  await tx`select pg_advisory_xact_lock(hashtext(${`exchange:${memberId}`}))`;
  const [existingRow] = await tx<ExchangeItemRow[]>`
    select * from network.exchange_items
    where app_id = 'ntwrk' and ref = ${ref} and member_id = ${memberId}
    for update
  `;
  const existing = existingRow ? rowToExchangeItem(existingRow) : undefined;
  if (!existing) return { ok: false, reason: "not_found" };
  if (existing.status === "removed_safety") return { ok: false, reason: "removed_safety" };
  if (existing.status === nextStatus) return { ok: true, item: existing };

  if (nextStatus === "active") {
    if (existing.status === "draft") return { ok: false, reason: "draft_requires_thread_publish" };
    if (existing.status !== "paused") return { ok: false, reason: "invalid_transition" };
    if (existing.expiresAt <= now) return { ok: false, reason: "expired" };
    const activeCount = await countActiveExchangeItems(tx, memberId);
    if (
      !exchangeListingAllowedForTier(
        qualityBand,
        existing.priceCents ?? 0,
        toSpecExchangeCategory(existing.category),
        activeCount,
      )
    ) {
      return { ok: false, reason: "tier_limit_or_category_blocked" };
    }
  } else if (nextStatus === "paused") {
    if (existing.status !== "active") return { ok: false, reason: "invalid_transition" };
  } else if (nextStatus === "fulfilled") {
    if (existing.status !== "active" && existing.status !== "matched") {
      return { ok: false, reason: "invalid_transition" };
    }
  } else if (nextStatus === "closed") {
    if (existing.status === "fulfilled") return { ok: false, reason: "invalid_transition" };
  }

  const [row] = nextStatus === "active"
    ? await tx<ExchangeItemRow[]>`
        update network.exchange_items
        set status = ${nextStatus}, updated_at = ${new Date(now)}
        where app_id = 'ntwrk'
          and id = ${existing.id}::uuid
          and member_id = ${memberId}
          and status = ${existing.status}
          and status <> 'removed_safety'
          and expires_at > ${new Date(now)}
        returning *
      `
    : await tx<ExchangeItemRow[]>`
        update network.exchange_items
        set status = ${nextStatus}, updated_at = ${new Date(now)}
        where app_id = 'ntwrk'
          and id = ${existing.id}::uuid
          and member_id = ${memberId}
          and status = ${existing.status}
          and status <> 'removed_safety'
        returning *
      `;
  return row ? { ok: true, item: rowToExchangeItem(row) } : { ok: false, reason: "update_failed" };
}

export async function renewExchangeItem(
  tx: SQL,
  ref: string,
  memberId: MemberId,
  now: number,
  qualityBand: QualityBand = "Q2Standard",
): Promise<{ ok: true; item: ExchangeItem } | { ok: false; reason: string }> {
  await tx`select pg_advisory_xact_lock(hashtext(${`exchange:${memberId}`}))`;
  const [existingRow] = await tx<ExchangeItemRow[]>`
    select * from network.exchange_items
    where app_id = 'ntwrk' and ref = ${ref} and member_id = ${memberId}
    for update
  `;
  const existing = existingRow ? rowToExchangeItem(existingRow) : undefined;
  if (!existing) return { ok: false, reason: "not_found" };
  const isActiveOrExpired = existing.status === "active" || existing.status === "expired";
  const safetyRemoved = existing.status === "removed_safety";
  if (!exchangeRenewalAllowed(existing.renewalCount, isActiveOrExpired, safetyRemoved)) {
    return { ok: false, reason: safetyRemoved ? "removed_safety" : "renewal_limit_reached" };
  }
  const activeCount = await countActiveExchangeItems(tx, memberId);
  const effectiveActiveCount = existing.status === "active" ? Math.max(0, activeCount - 1) : activeCount;
  if (
    !exchangeListingAllowedForTier(
      qualityBand,
      existing.priceCents ?? 0,
      toSpecExchangeCategory(existing.category),
      effectiveActiveCount,
    )
  ) {
    return { ok: false, reason: "tier_limit_or_category_blocked" };
  }
  const ttlMs = defaultExchangeTtlMs(existing.subCategory, existing.mode);
  const [row] = await tx<ExchangeItemRow[]>`
    update network.exchange_items
    set status = 'active',
        renewal_count = renewal_count + 1,
        expires_at = ${new Date(now + ttlMs)},
        updated_at = ${new Date(now)}
    where app_id = 'ntwrk'
      and id = ${existing.id}::uuid
      and member_id = ${memberId}
      and status = ${existing.status}
      and status <> 'removed_safety'
      and status in ('active', 'expired')
      and renewal_count = ${existing.renewalCount}
    returning *
  `;
  return row ? { ok: true, item: rowToExchangeItem(row) } : { ok: false, reason: "renewal_failed" };
}

export async function purgeExpiredExchangeItems(tx: SQL, now: number): Promise<number> {
  const rows = await tx<{ id: string }[]>`
    update network.exchange_items
    set status = 'expired', updated_at = ${new Date(now)}
    where app_id = 'ntwrk' and status = 'active' and expires_at <= ${new Date(now)}
    returning id::text as id
  `;
  return rows.length;
}

export async function deleteMemberExchangeItems(tx: SQL, memberId: MemberId): Promise<number> {
  const rows = await tx<{ id: string }[]>`
    delete from network.exchange_items
    where app_id = 'ntwrk' and member_id = ${memberId}
    returning id::text as id
  `;
  return rows.length;
}

export interface IsoWakeupCandidate {
  readonly seekerItem: ExchangeItem;
  readonly offerItem: ExchangeItem;
  readonly evidenceHash: string;
  readonly recheckDue: boolean;
}

export function exchangeEvidenceHash(offer: Pick<ExchangeItem, "id" | "city" | "category" | "subCategory" | "tags" | "priceCents">): string {
  return createHash("sha256")
    .update(JSON.stringify([offer.id, offer.city, offer.category, offer.subCategory, [...offer.tags].sort(), offer.priceCents]))
    .digest("hex")
    .slice(0, 24);
}

/** Find active seeking ISOs awakened by a newly published offering (using proved standingIntentRecheckDue). */
export async function findIsoWakeupCandidates(
  tx: SQL,
  newOffer: ExchangeItem,
  now: number,
  opts: { previousEvidenceByMember?: ReadonlyMap<MemberId, string>; queuedTodayByMember?: ReadonlyMap<MemberId, number>; dailyCap?: number } = {},
): Promise<IsoWakeupCandidate[]> {
  if (newOffer.status !== "active") return [];
  const rows = await tx<ExchangeItemRow[]>`
    select * from network.exchange_items
    where app_id = 'ntwrk'
      and city = ${newOffer.city}
      and category = ${newOffer.category}
      and status = 'active'
      and expires_at > ${new Date(now)}
      and member_id <> ${newOffer.memberId}
    order by created_at asc, id asc
    limit 200
  `;

  const offerTagSet = new Set(newOffer.tags);
  const evidence = exchangeEvidenceHash(newOffer);
  const dailyCap = opts.dailyCap ?? 3;
  const out: IsoWakeupCandidate[] = [];

  for (const row of rows) {
    const candidate = rowToExchangeItem(row);
    const compatible = exchangeSidesCompatible(
      toSpecExchangeMode(newOffer.mode),
      toSpecExchangeSide(newOffer.side),
      toSpecExchangeMode(candidate.mode),
      toSpecExchangeSide(candidate.side),
    );
    if (!compatible) continue;
    if (
      candidate.side === "seeking" &&
      candidate.priceCents !== null &&
      newOffer.priceCents !== null &&
      newOffer.priceCents > candidate.priceCents
    ) {
      continue;
    }
    const overlap = candidate.tags.some(t => offerTagSet.has(t));
    if (!overlap && candidate.subCategory !== newOffer.subCategory) continue;

    const prevEvidence = opts.previousEvidenceByMember?.get(candidate.memberId) ?? "";
    const queuedToday = opts.queuedTodayByMember?.get(candidate.memberId) ?? 0;
    const recheckDue = standingIntentRecheckDue(prevEvidence, evidence, 1, queuedToday, dailyCap);
    out.push({
      seekerItem: candidate,
      offerItem: newOffer,
      evidenceHash: evidence,
      recheckDue,
    });
  }
  return out;
}

/**
 * AES-256-GCM vault hook for consented adult home tours, pet/house-sitting, or heavy pickup.
 * Delegates strictly to `BoundedHomeHelpVenue` (`network.bounded_home_help_venue`) so private
 * street addresses NEVER appear in chat or `network.exchange_items`.
 */
export interface ExchangeHomeAddressVaultHook {
  readonly requiredForItem: (item: Pick<ExchangeItem, "subCategory">) => boolean;
  submitAddress(
    tx: SQL,
    actor: HomeHelpVenueActor,
    version: HomeHelpVenueVersion & { address: unknown },
  ): Promise<boolean>;
  revealAddress(
    tx: SQL,
    actor: HomeHelpVenueActor,
    version: HomeHelpVenueVersion,
  ): Promise<{ address: string } | undefined>;
  revokeAddress(
    tx: SQL,
    actor: HomeHelpVenueActor,
    version: HomeHelpVenueVersion,
  ): Promise<boolean>;
}

export function createExchangeHomeAddressVaultHook(
  venueVault: Pick<BoundedHomeHelpVenue, "submit" | "reveal" | "revoke">,
): ExchangeHomeAddressVaultHook {
  return {
    requiredForItem: item => requiresPrivateAddressVault(item.subCategory),
    submitAddress: (tx, actor, version) => venueVault.submit(tx, actor, version),
    revealAddress: (tx, actor, version) => venueVault.reveal(tx, actor, version),
    revokeAddress: (tx, actor, version) => venueVault.revoke(tx, actor, version),
  };
}

// ---- /exchange staff moderation routes (two-phase staff_audit) ----

const EXCHANGE_STAFF_PATH = "/exchange";
const STAFF_BODY_LIMIT = 4096;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type ExchangeStaffAudit = {
  at: number;
  actor: string;
  roles: StaffRole[];
  app: AppId;
  mode: "real";
  ok: boolean;
} & (
  | { action: "read_exchange_items"; detail?: { city?: string; status?: string } }
  | {
      action: "moderate_exchange_item";
      targetType: "case";
      targetId: string;
      reason: string;
      detail: { decision: "remove_safety" | "restore" };
    }
);

export interface ExchangeStaffDeps {
  transaction<T>(app: AppId, run: (tx: SQL) => Promise<T>): Promise<T>;
  writeAudit(tx: SQL, entry: ExchangeStaffAudit): Promise<void>;
  now(): number;
  qualityBandForMember?(tx: SQL, memberId: MemberId): Promise<QualityBand>;
}

export interface ExchangeStaffRoute {
  app: AppId;
  path: string;
  url: URL;
  user: StaffUser;
}

export async function writeExchangeStaffAudit(tx: SQL, entry: ExchangeStaffAudit): Promise<void> {
  const target = entry.action === "moderate_exchange_item" ? entry : undefined;
  await tx`
    insert into network.staff_audit (at, actor, roles, action, target_type, target_id, mode, ok, reason, detail, app_id)
    values (
      ${new Date(entry.at)},
      ${entry.actor},
      ${tx.array(entry.roles, "TEXT")},
      ${entry.action},
      ${target?.targetType ?? null},
      ${target?.targetId ?? null},
      ${entry.mode},
      ${entry.ok},
      ${target?.reason ?? null},
      ${(entry.detail ?? {}) as Record<string, unknown>}::jsonb,
      ${entry.app}
    )
  `;
}

function jsonResponse(status: number, value: unknown, allow?: string): Response {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store", ...(allow ? { allow } : {}) },
  });
}

export async function handleExchangeStaff(
  deps: ExchangeStaffDeps,
  request: Request,
  route: ExchangeStaffRoute,
): Promise<Response | undefined> {
  const { app, path, url, user } = route;
  if (path !== EXCHANGE_STAFF_PATH && !path.startsWith(`${EXCHANGE_STAFF_PATH}/`)) return;
  if (app !== "ntwrk") return jsonResponse(403, { ok: false, error: "exchange_ntwrk_only" });
  if (!user.id || !allowed(user, ["safety", "reviewer", "admin"], app, "real")) {
    return jsonResponse(403, { ok: false, error: "forbidden" });
  }

  const baseAudit = { actor: user.id, roles: [...rolesFor(user, app, "real")], app, mode: "real" as const };

  if (path === EXCHANGE_STAFF_PATH) {
    if (request.method !== "GET") return jsonResponse(405, { ok: false, error: "method_not_allowed" }, "GET");
    const city = url.searchParams.get("city")?.trim().toLowerCase() || undefined;
    const status = url.searchParams.get("status")?.trim() || undefined;
    const items = await deps.transaction(app, async tx => {
      const rows = await tx<ExchangeItemRow[]>`
        select * from network.exchange_items
        where app_id = 'ntwrk'
          ${city ? tx`and city = ${city}` : tx``}
          ${status ? tx`and status = ${status}` : tx``}
        order by updated_at desc, id asc
        limit 200
      `;
      await deps.writeAudit(tx, {
        ...baseAudit,
        at: deps.now(),
        action: "read_exchange_items",
        ok: true,
        detail: { ...(city ? { city } : {}), ...(status ? { status } : {}) },
      });
      return rows.map(rowToExchangeItem);
    });
    return jsonResponse(200, { ok: true, items });
  }

  const modMatch = /^\/exchange\/([^/]+)\/(remove|restore)$/.exec(path);
  if (!modMatch) return jsonResponse(404, { ok: false, error: "not_found" });
  if (request.method !== "POST") return jsonResponse(405, { ok: false, error: "method_not_allowed" }, "POST");

  let id: string;
  try {
    id = decodeURIComponent(modMatch[1]!);
  } catch {
    return jsonResponse(400, { ok: false, error: "invalid_id" });
  }
  const action = modMatch[2] as "remove" | "restore";
  if (!UUID_RE.test(id)) return jsonResponse(400, { ok: false, error: "invalid_id" });

  let reason = "";
  try {
    const bytes = await readCapped(request, STAFF_BODY_LIMIT);
    if (bytes === "too_large") return jsonResponse(413, { ok: false, error: "payload_too_large" });
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
    reason = typeof parsed.reason === "string" ? parsed.reason.trim() : typeof parsed.note === "string" ? parsed.note.trim() : "";
  } catch {
    return jsonResponse(400, { ok: false, error: "invalid_json" });
  }
  if (reason.length < 5 || reason.length > 500) {
    return jsonResponse(400, { ok: false, error: "reason_required" });
  }

  const nextStatus: ExchangeItemStatus = action === "remove" ? "removed_safety" : "active";
  const decision = action === "remove" ? "remove_safety" : "restore";
  const now = deps.now();

  const outcome = await deps.transaction(app, async tx => {
    const [existing] = await tx<ExchangeItemRow[]>`
      select * from network.exchange_items
      where app_id = 'ntwrk' and id = ${id}::uuid
      for update
    `;
    if (!existing) {
      await deps.writeAudit(tx, {
        ...baseAudit,
        at: now,
        action: "moderate_exchange_item",
        targetType: "case",
        targetId: id,
        reason,
        ok: false,
        detail: { decision },
      });
      return { kind: "not_found" as const };
    }
    if (action === "restore") {
      if (existing.status !== "removed_safety" || existing.expires_at.getTime() <= now) {
        const error = existing.status !== "removed_safety" ? "not_removed_safety" : "expired";
        await deps.writeAudit(tx, {
          ...baseAudit,
          at: now,
          action: "moderate_exchange_item",
          targetType: "case",
          targetId: id,
          reason,
          ok: false,
          detail: { decision },
        });
        return { kind: "conflict" as const, error };
      }
      await tx`select pg_advisory_xact_lock(hashtext(${`exchange:${existing.member_id}`}))`;
      const [owner] = await tx<{
        account_status: string;
        opted_out: boolean;
        member_age: number | null;
        person_id: string | null;
        person_deleted_at: Date | null;
        person_lowest_age: number | null;
        person_birth_date: number | null;
        person_birth_youngest: number | null;
        floor_lowest_age: number | null;
        floor_birth_youngest: number | null;
        signup_initial_minor_age: number | null;
        signup_eligible_at: Date | null;
        membership_state: string | null;
        banned: boolean;
        safety_held: boolean;
        quarantined: boolean;
        minor_signal: boolean;
      }[]>`
        select
          m.account_status,
          m.opted_out,
          m.age as member_age,
          m.person_id::text as person_id,
          p.deleted_at as person_deleted_at,
          p.lowest_age as person_lowest_age,
          p.birth_date as person_birth_date,
          p.birth_youngest as person_birth_youngest,
          f.lowest_age as floor_lowest_age,
          f.birth_youngest as floor_birth_youngest,
          se.initial_minor_age as signup_initial_minor_age,
          se.eligible_at as signup_eligible_at,
          ms.state as membership_state,
          (
            m.person_id is not null and exists(
              select 1 from platform.bans b
              where b.person_id = m.person_id
                 or (p.phone_hash is not null and b.phone_hash = p.phone_hash)
            )
          ) as banned,
          (
            m.person_id is not null and exists(
              select 1 from platform.staff_safety_holds h
              where h.person_id = m.person_id
                and (h.app_id is null or h.app_id = 'ntwrk')
                and not ('ntwrk' = any(h.released_apps))
            )
          ) as safety_held,
          (
            m.person_id is not null and exists(
              select 1 from platform.person_safety_quarantine q
              where q.person_id = m.person_id::text
                and q.active = true
                and q.cleared_at is null
            )
          ) as quarantined,
          (
            m.person_id is not null and exists(
              select 1 from platform.person_minor_signals s
              where s.person_id = m.person_id
            )
          ) as minor_signal
        from network.members m
        left join platform.people p on p.id = m.person_id
        left join platform.age_floor f on f.phone_hash = p.phone_hash
        left join platform.signup_eligibility se on se.person_id = m.person_id
        left join platform.memberships ms on ms.app_id = m.app_id and ms.member_id = m.id
        where m.app_id = 'ntwrk' and m.id = ${existing.member_id}
      `;
      const standingBlocked = !owner
        || owner.account_status === "removed"
        || owner.account_status === "restricted"
        || owner.opted_out
        || (owner.person_id !== null && owner.person_deleted_at !== null)
        || owner.membership_state === "removed"
        || owner.membership_state === "restricted"
        || owner.banned
        || owner.safety_held
        || owner.quarantined;
      if (standingBlocked) {
        await deps.writeAudit(tx, {
          ...baseAudit,
          at: now,
          action: "moderate_exchange_item",
          targetType: "case",
          targetId: id,
          reason,
          ok: false,
          detail: { decision },
        });
        return { kind: "conflict" as const, error: "owner_ineligible" };
      }
      const todayKey = earliestDayKeyOf(now);
      const ageReadings: number[] = [];
      for (const a of [owner.member_age, owner.person_lowest_age, owner.floor_lowest_age]) {
        if (validAge(a)) ageReadings.push(a);
      }
      for (const bk of [owner.person_birth_date, owner.person_birth_youngest, owner.floor_birth_youngest]) {
        if (bk !== null) {
          const computed = ageOnDay(Number(bk), todayKey);
          if (validAge(computed)) ageReadings.push(computed);
        }
      }
      if (owner.signup_initial_minor_age !== null && owner.signup_eligible_at !== null && now < owner.signup_eligible_at.getTime()) {
        const sa = signupAgeAt(owner.signup_initial_minor_age, owner.signup_eligible_at.getTime(), now);
        if (validAge(sa)) ageReadings.push(sa);
      }
      const effectiveAge = ageReadings.length > 0 ? Math.min(...ageReadings) : undefined;
      if (owner.minor_signal || effectiveAge === undefined || !exchangeAgeAllowed(effectiveAge)) {
        await deps.writeAudit(tx, {
          ...baseAudit,
          at: now,
          action: "moderate_exchange_item",
          targetType: "case",
          targetId: id,
          reason,
          ok: false,
          detail: { decision },
        });
        return { kind: "conflict" as const, error: "owner_not_adult" };
      }
      const qualityBand = (await deps.qualityBandForMember?.(tx, existing.member_id)) ?? "Q2Standard";
      const activeCount = await countActiveExchangeItems(tx, existing.member_id);
      if (
        !exchangeListingAllowedForTier(
          qualityBand,
          existing.price_cents ?? 0,
          toSpecExchangeCategory(existing.category),
          activeCount,
        )
      ) {
        await deps.writeAudit(tx, {
          ...baseAudit,
          at: now,
          action: "moderate_exchange_item",
          targetType: "case",
          targetId: id,
          reason,
          ok: false,
          detail: { decision },
        });
        return { kind: "conflict" as const, error: "tier_limit_or_category_blocked" };
      }
    }
    const [row] = action === "restore"
      ? await tx<ExchangeItemRow[]>`
          update network.exchange_items
          set status = ${nextStatus}, updated_at = ${new Date(now)}
          where app_id = 'ntwrk' and id = ${id}::uuid
            and status = 'removed_safety'
            and expires_at > ${new Date(now)}
          returning *
        `
      : await tx<ExchangeItemRow[]>`
          update network.exchange_items
          set status = ${nextStatus}, updated_at = ${new Date(now)}
          where app_id = 'ntwrk' and id = ${id}::uuid
          returning *
        `;
    await deps.writeAudit(tx, {
      ...baseAudit,
      at: now,
      action: "moderate_exchange_item",
      targetType: "case",
      targetId: id,
      reason,
      ok: Boolean(row),
      detail: { decision },
    });
    return row ? { kind: "ok" as const, item: rowToExchangeItem(row) } : { kind: "conflict" as const, error: "conflict" };
  });

  if (outcome.kind === "not_found") return jsonResponse(404, { ok: false, error: "not_found" });
  if (outcome.kind === "conflict") return jsonResponse(409, { ok: false, error: outcome.error });
  return jsonResponse(200, { ok: true, item: outcome.item });
}
