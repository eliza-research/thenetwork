import { CITY_TZ, cityTimezone, DAY, getCity, isAppId, isCity } from "@thenetwork/core";
import type { QueueRow, RecipientCheck } from "@thenetwork/blooio/queue";
import {
  gatheringAttendancePromptDelayMs, gatheringAttendancePromptLimitMs, gatheringNoticeAllowed, gatheringNoticeMayClaim,
  gatheringNoticeWindow, monthlyGatheringNoticePrefix, type GatheringNoticeKind,
} from "@thenetwork/core/rules/monthlyGatheringNotices";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { Accounts } from "@thenetwork/platform/accounts";
import type { AppInfo, JoinMode } from "@thenetwork/platform/apps";
import { bookedReminderWindow, gatheringEventPreference, storedGatheringInviteRecipientCurrent, type NetworkState } from "../src/network.ts";
import { BlooioAdapter } from "./channel.ts";
import { gatheringDeliveryEvent, gatheringDeliveryId, gatheringLocalStart, lockGatheringAdmission } from "./monthly-gathering-delivery.ts";
import { currentGatheringMember, gatheringRsvpReference, type GatheringRsvpKey } from "./monthly-gathering-rsvp.ts";
import { gatheringVenueStillCurrent } from "./monthly-gatherings.ts";
import type { NetworkRuntime } from "./runtime.ts";

export { monthlyGatheringNoticePrefix };

type GatheringAccounts = Pick<Accounts, "activeMembership" | "lowestAge">;
const labelByKind = { GatheringDayBefore: "day-before", GatheringNearStart: "near-start", GatheringAttendancePrompt: "attendance" } satisfies Record<GatheringNoticeKind, string>;
const kinds = Object.keys(labelByKind) as GatheringNoticeKind[];
const prefixFor = (kind: GatheringNoticeKind) => `${monthlyGatheringNoticePrefix}${labelByKind[kind]}:`;
const noticeKind = (id: string) => kinds.find(kind => id.startsWith(prefixFor(kind)));
const isAttendance = (kind: GatheringNoticeKind) => kind === "GatheringAttendancePrompt";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const E164 = /^\+[1-9]\d{7,14}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const MAX_REVISION = 2_147_483_647;
const MAX_EPOCH_MS = 253_402_300_799_999;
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

interface ReservedEvent extends GatheringRsvpKey {
  member_id: string; city: string; status: string; month: string; capacity: number;
  venue_kind: "curated" | "listing"; venue_ref: string; venue_name: string;
  reviewed_at: Date | null; starts_at: Date; ends_at: Date; responded_at: Date;
  choice: "attending" | "grouping" | "withdrawn";
  prefs: Parameters<typeof gatheringEventPreference>[0]; has_answer: boolean;
}

function validReservedEvent(event: ReservedEvent, kind?: GatheringNoticeKind): boolean {
  const startsAt = readDateEpochMs(event.starts_at);
  const endsAt = readDateEpochMs(event.ends_at);
  const respondedAt = readDateEpochMs(event.responded_at);
  const reviewedAt = event.reviewed_at === null ? null : readDateEpochMs(event.reviewed_at);
  return UUID.test(event.id)
    && validRevision(event.revision)
    && validMemberId(event.member_id)
    && isCity(event.city)
    && (event.venue_kind === "curated" || event.venue_kind === "listing")
    && validTextToken(event.venue_ref, 200)
    && (kind !== undefined && isAttendance(kind)
      ? typeof event.venue_name === "string" && event.venue_name.length > 0 && event.venue_name.length <= 200
      : validTextToken(event.venue_name, 200))
    && typeof event.capacity === "number" && Number.isSafeInteger(event.capacity) && event.capacity >= 1
    && (event.choice === "attending" || event.choice === "grouping" || event.choice === "withdrawn")
    && typeof event.has_answer === "boolean"
    && (event.reviewed_at === null || reviewedAt !== undefined)
    && startsAt !== undefined && endsAt !== undefined && respondedAt !== undefined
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

function inWindow(kind: GatheringNoticeKind, event: ReservedEvent, now: number): boolean {
  if (!validEpochMs(now)) return false;
  const startsAt = readDateEpochMs(event.starts_at);
  const endsAt = readDateEpochMs(event.ends_at);
  if (startsAt === undefined || endsAt === undefined || startsAt >= endsAt) return false;
  const booked = !isAttendance(kind) && bookedReminderWindow(kind === "GatheringDayBefore" ? "day-before-reminder" : "near-meeting-reminder", now, startsAt);
  return gatheringNoticeWindow(kind, booked, now - endsAt);
}

function card(event: ReservedEvent, kind: GatheringNoticeKind, app: AppInfo): string {
  const ref = `${gatheringRsvpReference(event.id)} ${event.revision}`;
  const brand = app.id === "ntwrk" ? "the Network" : app.name;
  if (isAttendance(kind)) return `Did you attend ${brand}'s monthly gathering? Reply with one line.\n`
    + `GATHERING ATTENDED ${ref} YES\nGATHERING ATTENDED ${ref} NO`;
  const tz = cityTimezone(event.city) ?? CITY_TZ.nyc;
  const cityLabel = event.city === "nyc" ? "New York time" : `${(isCity(event.city) ? getCity(event.city)?.name : undefined) ?? event.city} time`;
  return `You're on the list for ${brand}'s monthly gathering on ${gatheringLocalStart(event.starts_at, tz)} ${cityLabel} at ${event.venue_name}. To withdraw, reply with the line below.\n`
    + `WITHDRAW GATHERING ${ref}`;
}

async function reservedEvent(tx: SQL, app: AppInfo, key: GatheringRsvpKey, memberId: string, city?: string): Promise<ReservedEvent | undefined> {
  if (!isAppId(app.id) || (city !== undefined && !isCity(city)) || !UUID.test(key.id) || !validRevision(key.revision) || !validMemberId(memberId)) return;
  const [event] = await tx<ReservedEvent[]>`select g.*,r.member_id,r.choice,r.responded_at,m.prefs,
      exists(select 1 from network.monthly_gathering_attendance a where a.app_id=g.app_id and a.gathering_id=g.id
        and a.revision=g.revision and a.member_id=r.member_id) as has_answer
    from network.monthly_gatherings g join network.monthly_gathering_rsvps r
      on r.app_id=g.app_id and r.gathering_id=g.id and r.revision=g.revision
    join network.members m on m.app_id=r.app_id and m.id=r.member_id
    where g.app_id=${app.id} ${city ? tx`and g.city=${city}` : tx``} and g.id=${key.id} and g.revision=${key.revision} and r.member_id=${memberId}`;
  if (!event) return;
  return event;
}

async function currentNotice(tx: SQL, accounts: GatheringAccounts, app: AppInfo, event: ReservedEvent,
  expectedRevision: number, address: string, kind: GatheringNoticeKind, rollout: boolean, trusted: boolean, now: number): Promise<boolean> {
  if (!validEpochMs(now) || !validE164(address) || !validReservedEvent(event, kind) || !inWindow(kind, event, now)) return false;
  const reviewedAt = event.reviewed_at ? readDateEpochMs(event.reviewed_at) : undefined;
  const respondedAt = readDateEpochMs(event.responded_at);
  const startsAt = readDateEpochMs(event.starts_at);
  if (respondedAt === undefined || startsAt === undefined) return false;
  const approved = event.status === "approved" && event.revision === expectedRevision
    && reviewedAt !== undefined && reviewedAt > 0 && reviewedAt <= now && reviewedAt < startsAt;
  const reserved = (event.choice === "attending" || event.choice === "grouping") && respondedAt <= now;
  const current = trusted === true && safeEventPreference(event.prefs)
    && await currentGatheringMember(tx, accounts, { app, memberId: event.member_id, e164: address }, event.city, now);
  const venue = !isAttendance(kind) && await gatheringVenueStillCurrent(tx, event, now);
  return gatheringNoticeAllowed(rollout === true, approved, reserved, current, true, venue, event.has_answer, kind);
}

export async function queueGatheringNotices(rt: NetworkRuntime, accountsFor: (tx: SQL) => GatheringAccounts, now: () => number): Promise<void> {
  let app: AppInfo;
  let city: string;
  let runScoped: NetworkRuntime["scoped"];
  let runUnitOfWork: NetworkRuntime["unitOfWork"];
  let resolveAddress: NetworkRuntime["addressOf"];
  let readNow: () => number | undefined;
  let at: number;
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
    at = firstNow;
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
  const reminderUpper = Math.min(MAX_EPOCH_MS, at + DAY);
  const attendanceUpper = Math.max(-MAX_EPOCH_MS, at - gatheringAttendancePromptDelayMs);
  const attendanceLower = Math.max(-MAX_EPOCH_MS, at - gatheringAttendancePromptLimitMs);
  const candidates = await runScoped(tx => tx<(GatheringRsvpKey & { member_id: string })[]>`select g.id,g.revision,r.member_id
    from network.monthly_gatherings g join network.monthly_gathering_rsvps r
      on r.app_id=g.app_id and r.gathering_id=g.id and r.revision=g.revision
    where g.app_id=${app.id} and g.city=${city} and g.status='approved' and r.choice<>'withdrawn'
      and ((g.starts_at>${new Date(at)} and g.starts_at<=${new Date(reminderUpper)})
        or (g.ends_at<=${new Date(attendanceUpper)} and g.ends_at>${new Date(attendanceLower)}
          and not exists (select 1 from network.monthly_gathering_attendance a where a.app_id=g.app_id
            and a.gathering_id=g.id and a.revision=g.revision and a.member_id=r.member_id)))
    order by g.starts_at,g.id,r.member_id`);
  if (!candidates.length) return;
  await runUnitOfWork(async net => {
    if (!net || typeof net.matchingEnabled !== "function" || net.matchingEnabled() !== true) return;
    for (const candidate of candidates) {
      if (typeof candidate.id !== "string" || !UUID.test(candidate.id) || !validRevision(candidate.revision) || !validMemberId(candidate.member_id)) continue;
      const key: GatheringRsvpKey = { id: candidate.id, revision: candidate.revision };
      const memberId = candidate.member_id;
      const address = resolveAddress(memberId);
      if (!validE164(address)) continue;
      const notice = await runScoped(async tx => {
        const currentAt = readNow();
        if (currentAt === undefined) return;
        let accounts: GatheringAccounts | undefined;
        try { accounts = snapshotAccounts(accountsFor(tx)); } catch { accounts = undefined; }
        if (!accounts) return;
        const event = await reservedEvent(tx, app, key, memberId, city);
        const kind = event && kinds.find(item => validReservedEvent(event, item) && inWindow(item, event, currentAt));
        if (!event || !kind) return;
        const id = gatheringDeliveryId(key, memberId, prefixFor(kind));
        const [saved] = await tx`select id from network.messages where app_id=${app.id} and id=${id}`;
        if (!saved && await currentNotice(tx, accounts, app, event, key.revision, address, kind, true, true, currentAt)) {
          return { id, body: card(event, kind, app), kind, startsAt: event.starts_at.getTime() };
        }
      });
      if (notice) net.sendGatheringRsvpNotice(memberId, notice);
    }
  });
}

export async function lockGatheringNoticeAdmission(tx: SQL, app: string, runtimeId: string, row: QueueRow): Promise<void> {
  if (!isAppId(app) || !validTextToken(runtimeId, 200)) return;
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
  const kind = noticeKind(id);
  if (kind) await lockGatheringAdmission(tx, app, runtimeId, { id, memberId, app: rowApp } as QueueRow, prefixFor(kind));
}

export async function gatheringNoticeAdmission(tx: SQL, app: AppInfo, runtimeId: string, accounts: GatheringAccounts,
  row: QueueRow, now: number): Promise<RecipientCheck> {
  const refused: RecipientCheck = { ok: false, reason: "gathering_notice_changed" };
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
      || !validE164(candidateTo) || candidateKind !== "transactional" || !validQueueBody(candidateText)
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
  const kind = noticeKind(rowId);
  const key = kind && gatheringDeliveryEvent({ id: rowId, memberId }, prefixFor(kind));
  if (!kind || !key || rowApp !== cleanApp.id || rowId !== gatheringDeliveryId(key, memberId, prefixFor(kind))) return refused;
  const [saved] = await tx<{ state: unknown }[]>`select state from network.network_state where id=${runtimeId} and app_id=${cleanApp.id}`;
  const state = saved ? readStoredNetworkState(saved.state) : undefined;
  const event = state ? await reservedEvent(tx, cleanApp, key, memberId) : undefined;
  if (!state || !event || !validReservedEvent(event, kind)) return refused;
  const exactPayload = text === card(event, kind, cleanApp);
  const current = exactPayload && await currentNotice(tx, cleanAccounts, cleanApp, event, key.revision, to, kind,
    state.matchingEnabled === true, safeStoredRecipientCurrent(state, memberId, now), now);
  const type = isAttendance(kind) ? "feedback_request" : "reminder";
  const [message] = await tx`select id from network.messages where app_id=${cleanApp.id} and id=${rowId} and member_id=${memberId}
    and direction='outbound' and type=${type} and not system and not proactive and opportunity_id is null and body=${text}`;
  return gatheringNoticeMayClaim(current, exactPayload, !!message) ? { ok: true } : refused;
}
