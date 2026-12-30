import { CITY_TZ, cityTimezone, getCity, isAppId, isCity } from "@thenetwork/core";
import { attention } from "@thenetwork/engine";
import type { QueueRow, RecipientCheck } from "@thenetwork/blooio/queue";
import {
  gatheringInvitationMayAdmit, gatheringInvitationRecipientCurrent, gatheringInvitationReviewCurrent, monthlyGatheringInvitePrefix,
} from "@thenetwork/core/rules/monthlyGatheringDelivery";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { Accounts } from "@thenetwork/platform/accounts";
import type { AppInfo, JoinMode } from "@thenetwork/platform/apps";
import { gatheringEventPreference, storedGatheringInviteRecipientCurrent, type NetworkState } from "../src/network.ts";
import { BlooioAdapter } from "./channel.ts";
import { currentGatheringMember, gatheringRsvpReference, type GatheringRsvpKey } from "./monthly-gathering-rsvp.ts";
import { gatheringVenueStillCurrent } from "./monthly-gatherings.ts";
import { lockPublicEventCatalog } from "./public-events.ts";
import type { NetworkRuntime } from "./runtime.ts";

export { monthlyGatheringInvitePrefix };

type GatheringAccounts = Pick<Accounts, "activeMembership" | "lowestAge">;
interface InviteeRow extends GatheringRsvpKey { member_id: string }
interface ReviewedInvite {
  city: string; status: string; revision: number; capacity: number; month: string;
  venue_kind: "curated" | "listing"; venue_ref: string; venue_name: string;
  reviewed_at: Date; selection_reviewed_at: Date; starts_at: Date; ends_at: Date;
  has_rsvp: boolean; reserved: number;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const POSITIVE_INT = /^[1-9][0-9]{0,9}$/;
const E164 = /^\+[1-9]\d{7,14}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const MAX_REVISION = 2_147_483_647;
const MAX_EPOCH_MS = 253_402_300_799_999;
const MAX_TZ_CACHE = 64;
const JOIN_MODES: Record<JoinMode, true> = { invite: true, open: true, waitlist: true };

const validJoinMode = (value: unknown): value is JoinMode =>
  typeof value === "string" && Object.hasOwn(JOIN_MODES, value);

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const validRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_REVISION;

const validMemberId = (value: unknown): value is string =>
  typeof value === "string" && MEMBER_ID.test(value);

const validTextToken = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim() && !CONTROL_CHARS.test(value);

const validPrefix = (value: unknown): value is string =>
  validTextToken(value, 128);

const validE164 = (value: unknown): value is string =>
  typeof value === "string" && E164.test(value);

const validQueueBody = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\u0000");

function readDateEpochMs(value: unknown): number | undefined {
  try {
    if (!(value instanceof Date)) return;
    const ms = value.getTime();
    return validEpochMs(ms) ? ms : undefined;
  } catch {
    return;
  }
}

function validReviewedInvite(event: ReviewedInvite): boolean {
  const reviewedAt = readDateEpochMs(event.reviewed_at);
  const selectionReviewedAt = readDateEpochMs(event.selection_reviewed_at);
  const startsAt = readDateEpochMs(event.starts_at);
  const endsAt = readDateEpochMs(event.ends_at);
  return isCity(event.city)
    && (event.venue_kind === "curated" || event.venue_kind === "listing")
    && validTextToken(event.venue_ref, 200)
    && validTextToken(event.venue_name, 200)
    && validRevision(event.revision)
    && typeof event.capacity === "number" && Number.isSafeInteger(event.capacity) && event.capacity >= 1
    && typeof event.reserved === "number" && Number.isSafeInteger(event.reserved) && event.reserved >= 0
    && typeof event.has_rsvp === "boolean"
    && reviewedAt !== undefined && selectionReviewedAt !== undefined && startsAt !== undefined && endsAt !== undefined
    && startsAt < endsAt;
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

function snapshotAccounts(raw: unknown): GatheringAccounts | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const candidate = raw as GatheringAccounts;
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

function readStoredNetworkState(input: unknown): NetworkState | undefined {
  let value = input;
  if (typeof input === "string") {
    try { value = JSON.parse(input); } catch { return; }
  }
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;
    const matchingDesc = Object.getOwnPropertyDescriptor(value, "matchingEnabled");
    const membersDesc = Object.getOwnPropertyDescriptor(value, "members");
    const declinedDesc = Object.getOwnPropertyDescriptor(value, "declinedIds");
    if (!matchingDesc || !Object.hasOwn(matchingDesc, "value") || typeof matchingDesc.value !== "boolean"
      || !membersDesc || !Object.hasOwn(membersDesc, "value") || !Array.isArray(membersDesc.value)
      || !membersDesc.value.every(member => !!member && typeof member === "object" && !Array.isArray(member))
      || !declinedDesc || !Object.hasOwn(declinedDesc, "value") || !Array.isArray(declinedDesc.value)
      || !declinedDesc.value.every(id => typeof id === "string")) {
      return;
    }
    for (const optionalArray of ["trust", "reports"] as const) {
      const desc = Object.getOwnPropertyDescriptor(value, optionalArray);
      if (desc !== undefined) {
        if (!Object.hasOwn(desc, "value")) return;
        if (desc.value !== undefined && desc.value !== null) {
          if (!Array.isArray(desc.value) || !desc.value.every(item => !!item && typeof item === "object" && !Array.isArray(item))) return;
        }
      }
    }
    return value as NetworkState;
  } catch {
    return;
  }
}

function safeStoredRecipientCurrent(state: NetworkState, memberId: string, now: number): boolean {
  try {
    return storedGatheringInviteRecipientCurrent(state, memberId, now) === true;
  } catch {
    return false;
  }
}

function safeEventPreference(prefs: Parameters<typeof gatheringEventPreference>[0]): boolean {
  try {
    return gatheringEventPreference(prefs) === true;
  } catch {
    return false;
  }
}

function parseDeliveryKey(id: string, memberId: string, prefix: string): GatheringRsvpKey | undefined {
  if (!validPrefix(prefix) || !validMemberId(memberId) || !id.startsWith(prefix)) return;
  const rest = id.slice(prefix.length);
  const firstColon = rest.indexOf(":");
  if (firstColon <= 0) return;
  const secondColon = rest.indexOf(":", firstColon + 1);
  if (secondColon <= firstColon + 1) return;
  const eventId = rest.slice(0, firstColon);
  const rawRevision = rest.slice(firstColon + 1, secondColon);
  const tailMember = rest.slice(secondColon + 1);
  if (!UUID.test(eventId) || !POSITIVE_INT.test(rawRevision) || tailMember !== memberId) return;
  const revision = Number(rawRevision);
  if (validRevision(revision) && id === `${prefix}${eventId}:${revision}:${memberId}`) {
    return { id: eventId, revision };
  }
}

export function gatheringDeliveryId(event: GatheringRsvpKey, memberId: string, prefix = monthlyGatheringInvitePrefix): string {
  let id: unknown;
  let revision: unknown;
  try {
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw new TypeError("Invalid gathering RSVP key");
    }
    id = event.id;
    revision = event.revision;
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Invalid gathering RSVP key");
  }
  if (typeof id !== "string" || !UUID.test(id) || !validRevision(revision) || !validMemberId(memberId) || !validPrefix(prefix)) {
    throw new TypeError("Invalid gathering delivery identifier arguments");
  }
  return `${prefix}${id}:${revision}:${memberId}`;
}

export function gatheringDeliveryEvent(row: Pick<QueueRow, "id" | "memberId">, prefix = monthlyGatheringInvitePrefix): GatheringRsvpKey | undefined {
  let id: unknown;
  let memberId: unknown;
  try {
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    id = row.id;
    memberId = row.memberId;
  } catch {
    return;
  }
  if (typeof id !== "string" || typeof memberId !== "string") return;
  return parseDeliveryKey(id, memberId, prefix);
}

const localStartByTz = new Map<string, Intl.DateTimeFormat>();

export const gatheringLocalStart = (startsAt: Date, tz = "America/New_York"): string => {
  let isDate = false;
  try {
    isDate = startsAt instanceof Date;
  } catch {
    isDate = false;
  }
  if (!isDate) throw new TypeError("Invalid gathering start Date");
  const ms = startsAt.getTime();
  if (!validEpochMs(ms)) throw new RangeError("Invalid gathering start timestamp");
  if (typeof tz !== "string" || !validTextToken(tz, 128)) throw new RangeError("Invalid gathering timeZone");
  let fmt = localStartByTz.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit",
    });
    if (localStartByTz.size >= MAX_TZ_CACHE) {
      const oldest = localStartByTz.keys().next().value;
      if (oldest !== undefined) localStartByTz.delete(oldest);
    }
    localStartByTz.set(tz, fmt);
  }
  return fmt.format(startsAt);
};

function gatheringBrandName(app: AppInfo): string {
  return app.id === "ntwrk" ? "The Network" : app.name;
}

function gatheringCityTimeLabel(city: string): string {
  if (city === "nyc") return "New York time";
  const info = isCity(city) ? getCity(city) : undefined;
  return `${info?.name ?? city} time`;
}

function invitationCard(event: ReviewedInvite, id: string, app: AppInfo): string {
  const tz = cityTimezone(event.city) ?? CITY_TZ.nyc;
  return attention.withPausePath(`${gatheringBrandName(app)}'s monthly gathering is ${gatheringLocalStart(event.starts_at, tz)} ${gatheringCityTimeLabel(event.city)} at ${event.venue_name}. Reply with the first line below to reserve a place. Reply with the second line to also let staff consider you for a small conversation group.\n`
    + `RSVP GATHERING ${gatheringRsvpReference(id)} ${event.revision} YES\n`
    + `RSVP GATHERING ${gatheringRsvpReference(id)} ${event.revision} YES WITH GROUPING`);
}

/** The card queued before the grouping line was offered; admission still honors it for that transition. */
function legacyInvitationCard(event: ReviewedInvite, id: string, app: AppInfo): string {
  const tz = cityTimezone(event.city) ?? CITY_TZ.nyc;
  return attention.withPausePath(`${gatheringBrandName(app)}'s monthly gathering is ${gatheringLocalStart(event.starts_at, tz)} ${gatheringCityTimeLabel(event.city)} at ${event.venue_name}. Reply with the line below to reserve a place.\n`
    + `RSVP GATHERING ${gatheringRsvpReference(id)} ${event.revision} YES`);
}

async function reviewedInvite(tx: SQL, app: AppInfo, key: GatheringRsvpKey, memberId: string, city?: string): Promise<ReviewedInvite | undefined> {
  if (!isAppId(app.id) || (city !== undefined && !isCity(city)) || !UUID.test(key.id) || !validRevision(key.revision) || !validMemberId(memberId)) return;
  const [event] = await tx<ReviewedInvite[]>`select g.*,r.reviewed_at as selection_reviewed_at,
      exists (select 1 from network.monthly_gathering_rsvps s where s.app_id=g.app_id and s.gathering_id=g.id
        and s.revision=g.revision and s.member_id=i.member_id) as has_rsvp,
      (select count(*)::int from network.monthly_gathering_rsvps s where s.app_id=g.app_id and s.gathering_id=g.id
        and s.revision=g.revision and s.choice<>'withdrawn') as reserved
    from network.monthly_gatherings g join network.monthly_gathering_invitation_reviews r
      on r.app_id=g.app_id and r.gathering_id=g.id and r.revision=g.revision
    join network.monthly_gathering_invitees i on i.app_id=r.app_id and i.gathering_id=r.gathering_id and i.revision=r.revision
    where g.app_id=${app.id} ${city ? tx`and g.city=${city}` : tx``} and g.id=${key.id} and g.revision=${key.revision}
      and i.member_id=${memberId} and i.position<=r.recipient_count and r.recipient_count<=g.capacity`;
  if (!event || !validReviewedInvite(event)) return;
  return event;
}

async function reviewCurrent(tx: SQL, event: ReviewedInvite, revision: number, rollout: boolean, now: number): Promise<boolean> {
  if (!validEpochMs(now) || !validReviewedInvite(event)) return false;
  return gatheringInvitationReviewCurrent(rollout === true, event.status === "approved", event.revision === revision, true,
    event.reviewed_at.getTime(), event.selection_reviewed_at.getTime(), event.starts_at.getTime(), now)
    && await gatheringVenueStillCurrent(tx, event, now);
}

async function recipientCurrent(tx: SQL, accounts: GatheringAccounts, app: AppInfo, event: ReviewedInvite,
  memberId: string, address: string, trustedActive: boolean, now: number): Promise<boolean> {
  if (!validEpochMs(now) || !validMemberId(memberId) || !validE164(address)) return false;
  const [member] = await tx<{ prefs: Parameters<typeof gatheringEventPreference>[0] }[]>`select prefs from network.members where app_id=${app.id} and id=${memberId}`;
  const current = !!member && await currentGatheringMember(tx, accounts, { app, memberId, e164: address }, event.city, now);
  return gatheringInvitationRecipientCurrent(current, trustedActive === true, safeEventPreference(member?.prefs), event.has_rsvp, event.reserved < event.capacity);
}

export async function queueReviewedGatheringInvitations(rt: NetworkRuntime, accountsFor: (tx: SQL) => GatheringAccounts, now: () => number): Promise<void> {
  let app: AppInfo;
  let city: string;
  let runScoped: NetworkRuntime["scoped"];
  let runUnitOfWork: NetworkRuntime["unitOfWork"];
  let resolveAddress: NetworkRuntime["addressOf"];
  let readNow: () => number | undefined;
  let initialAt: number;
  try {
    if (!rt || typeof rt !== "object" || typeof accountsFor !== "function" || typeof now !== "function") return;
    const candidateApp = snapshotNtwrkApp(rt.app);
    const rawCity = rt.city;
    const candidateCity = typeof rawCity === "string" ? (rawCity || "nyc") : undefined;
    const matchingAllowed = rt.matchingAllowed;
    const net = rt.net;
    const adapter = rt.adapter;
    const candidateScoped = rt.scoped;
    const candidateUnitOfWork = rt.unitOfWork;
    const candidateAddressOf = rt.addressOf;
    if (!candidateApp || !candidateCity || !isCity(candidateCity) || matchingAllowed !== true
      || !net || typeof net !== "object" || typeof net.matchingEnabled !== "function" || net.matchingEnabled() !== true
      || (typeof net.quietProactiveEnabled === "function" && net.quietProactiveEnabled() === true)
      || !(adapter instanceof BlooioAdapter)
      || typeof candidateScoped !== "function" || typeof candidateUnitOfWork !== "function" || typeof candidateAddressOf !== "function") {
      return;
    }
    const firstNow = now();
    if (!validEpochMs(firstNow)) return;
    app = candidateApp;
    city = candidateCity;
    initialAt = firstNow;
    runScoped = candidateScoped.bind(rt);
    runUnitOfWork = candidateUnitOfWork.bind(rt);
    resolveAddress = candidateAddressOf.bind(rt);
    readNow = () => {
      try {
        const value = now();
        return validEpochMs(value) ? value : undefined;
      } catch {
        return;
      }
    };
  } catch {
    return;
  }
  const candidates = await runScoped(tx => tx<InviteeRow[]>`select g.id,g.revision,i.member_id
    from network.monthly_gatherings g join network.monthly_gathering_invitees i on i.app_id=g.app_id and i.gathering_id=g.id and i.revision=g.revision
    where g.app_id=${app.id} and g.city=${city} and g.status='approved' and g.starts_at>${new Date(initialAt)}
      and not exists (select 1 from network.monthly_gathering_rsvps s where s.app_id=g.app_id and s.gathering_id=g.id
        and s.revision=g.revision and s.member_id=i.member_id)
      and not exists (select 1 from network.messages m where m.app_id=g.app_id
        and m.id=${monthlyGatheringInvitePrefix} || g.id::text || ':' || g.revision::text || ':' || i.member_id)
    order by g.starts_at,g.id,i.position`);
  if (!candidates.length) return;
  await runUnitOfWork(async net => {
    if (!net || typeof net.matchingEnabled !== "function" || net.matchingEnabled() !== true) return;
    for (const candidate of candidates) {
      if (typeof candidate.id !== "string" || !UUID.test(candidate.id) || !validRevision(candidate.revision) || !validMemberId(candidate.member_id)) continue;
      const key: GatheringRsvpKey = { id: candidate.id, revision: candidate.revision };
      const memberId = candidate.member_id;
      const address = resolveAddress(memberId);
      if (!validE164(address)) continue;
      const id = gatheringDeliveryId(key, memberId);
      const notice = await runScoped(async tx => {
        const [stored] = await tx`select id from network.messages where app_id=${app.id} and id=${id}`;
        if (stored) return;
        const at = readNow();
        if (at === undefined) return;
        let accounts: GatheringAccounts | undefined;
        try { accounts = snapshotAccounts(accountsFor(tx)); } catch { accounts = undefined; }
        if (!accounts) return;
        const event = await reviewedInvite(tx, app, key, memberId, city);
        if (event && await reviewCurrent(tx, event, key.revision, true, at) &&
          await recipientCurrent(tx, accounts, app, event, memberId, address, true, at)) return invitationCard(event, key.id, app);
      });
      if (notice) net.askReviewedGatheringInvitation(memberId, id, notice);
    }
  });
}

export async function lockGatheringAdmission(tx: SQL, app: string, runtimeId: string, row: QueueRow, prefix = monthlyGatheringInvitePrefix): Promise<void> {
  if (!isAppId(app) || !validTextToken(runtimeId, 200) || !validPrefix(prefix)) return;
  let id: unknown;
  let memberId: unknown;
  let rowApp: unknown;
  try {
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    id = row.id;
    memberId = row.memberId;
    rowApp = row.app;
  } catch {
    return;
  }
  if (rowApp !== app || typeof id !== "string" || typeof memberId !== "string") return;
  const key = parseDeliveryKey(id, memberId, prefix);
  if (!key) return;
  await tx`select id from network.network_state where id=${runtimeId} and app_id=${app} for share`;
  const [event] = await tx<{ venue_kind: string }[]>`select venue_kind from network.monthly_gatherings where app_id=${app} and id=${key.id} for share`;
  if (event?.venue_kind === "listing") await lockPublicEventCatalog(tx);
}

export async function gatheringInvitationAdmission(tx: SQL, app: AppInfo, runtimeId: string, accounts: GatheringAccounts,
  row: QueueRow, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "gathering_invitation_changed" };
  if (!validEpochMs(now) || !validTextToken(runtimeId, 200)) return refused;
  const cleanApp = snapshotNtwrkApp(app);
  const cleanAccounts = snapshotAccounts(accounts);
  if (!cleanApp || !cleanAccounts) return refused;
  let rowId: string;
  let rowApp: string;
  let memberId: string;
  let to: string;
  let text: string;
  try {
    if (!row || typeof row !== "object" || Array.isArray(row)) return refused;
    const candidateId = row.id;
    const candidateApp = row.app;
    const candidateMemberId = row.memberId;
    const candidateTo = row.to;
    const candidateKind = row.kind;
    const candidateText = row.text;
    const candidateOppId = row.oppId;
    const candidateMediaUrls = row.mediaUrls;
    if (typeof candidateId !== "string" || candidateApp !== cleanApp.id || !validMemberId(candidateMemberId)
      || !validE164(candidateTo) || candidateKind !== "proactive" || !validQueueBody(candidateText)
      || candidateOppId !== undefined || !Array.isArray(candidateMediaUrls) || candidateMediaUrls.length !== 0) {
      return refused;
    }
    rowId = candidateId;
    rowApp = candidateApp;
    memberId = candidateMemberId;
    to = candidateTo;
    text = candidateText;
  } catch {
    return refused;
  }
  const key = parseDeliveryKey(rowId, memberId, monthlyGatheringInvitePrefix);
  if (!key || rowApp !== cleanApp.id) return refused;
  const exactQueueKey = rowId === gatheringDeliveryId(key, memberId);
  if (!exactQueueKey) return refused;
  const [saved] = await tx<{ state: unknown }[]>`select state from network.network_state where id=${runtimeId} and app_id=${cleanApp.id}`;
  const state = saved ? readStoredNetworkState(saved.state) : undefined;
  const event = state ? await reviewedInvite(tx, cleanApp, key, memberId) : undefined;
  if (!state || !event) return refused;
  const exactPayload = text === invitationCard(event, key.id, cleanApp) || text === legacyInvitationCard(event, key.id, cleanApp);
  const currentReview = exactPayload && await reviewCurrent(tx, event, key.revision, state.matchingEnabled === true, now);
  const eligible = currentReview && await recipientCurrent(tx, cleanAccounts, cleanApp, event, memberId, to,
    safeStoredRecipientCurrent(state, memberId, now), now);
  const [message] = await tx`select id from network.messages where app_id=${cleanApp.id} and id=${rowId} and member_id=${memberId}
      and direction='outbound' and type='info' and not system and proactive and opportunity_id is null and body=${text}`;
  return gatheringInvitationMayAdmit(currentReview, eligible, exactPayload, exactQueueKey, !!message) ? { ok: true } : refused;
}
