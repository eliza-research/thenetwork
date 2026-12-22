import { createHash, randomBytes } from "node:crypto";
import { canJoin, checkMeetupIcsLeaks, CITY_TZ, escapeIcsText, foldIcsLine, getCity, isDevLoopbackAllowed, isMinor, localParts, validAge } from "@thenetwork/core";
import { calendarChoice, calendarDownloadAllowed, calendarInviteExpiresAt, calendarInvitePath, calendarMeetingEligible } from "@thenetwork/core/rules/calendarInvite";
import { teenFriendApp } from "@thenetwork/core/rules/matchLane";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { Accounts } from "@thenetwork/platform/accounts";
import type { AppInfo } from "@thenetwork/platform/apps";
import { canMatchInApp } from "@thenetwork/platform/age";
import { memberCommandOwner, type MemberCommandOwner } from "./member-command.ts";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const NO_BOOKING = "I couldn't find a confirmed upcoming meeting for that calendar invite.";
const WHICH_BOOKING_PREFIX = "Which meeting should I use? Send ‘calendar invite on YYYY-MM-DD at HH:MM’ with the ";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

type CalendarRequest = { localStart?: string };

export function calendarInviteRequest(text: string): CalendarRequest | undefined {
  const match = /^(?:please )?(?:send me (?:a |the )?|i (?:want|need) (?:a |the )?|i(?:['’]d| would) like (?:a |the )?)?calendar invite(?: for (?:my|our) meeting)?(?: on (\d{4}-\d{2}-\d{2}) at ((?:[01]\d|2[0-3]):[0-5]\d))?(?: for (?:my|our) meeting)?(?:,? (?:please|thanks|thank you))?[.!?]?$/i.exec(text.trim().replace(/\s+/g, " "));
  if (match) return match[1] ? { localStart: `${match[1]} ${match[2]}` } : {};
}

function cityTz(city?: string | null): string {
  const key = city?.trim().toLowerCase();
  if (key && key in CITY_TZ) return CITY_TZ[key as keyof typeof CITY_TZ];
  return CITY_TZ.nyc;
}

function cityLabel(city?: string | null): string {
  const key = city?.trim().toLowerCase();
  if (key === "nyc") return "New York";
  const spec = key ? getCity(key) : undefined;
  return spec?.name ?? "local";
}

function whichBookingPrompt(city?: string | null): string {
  return `${WHICH_BOOKING_PREFIX}${cityLabel(city)} date and 24-hour time.`;
}

function isWhichBookingReply(reply: string): boolean {
  return reply.startsWith(WHICH_BOOKING_PREFIX) && reply.endsWith(" date and 24-hour time.");
}

function networkCityOf(networkId: string): string {
  const part = networkId.split(":")[1]?.trim().toLowerCase();
  return part && part in CITY_TZ ? part : "nyc";
}

function localStart(at: number, city?: string | null): string {
  const { year, month, day, hour, minute } = localParts(at, cityTz(city));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}`;
}

interface Booking {
  id: string;
  meeting_at: Date;
  venue: string | null;
  venue_area: string | null;
  end_at: number | null;
  revision: number;
  booking_told: boolean;
  city: string | null;
  category: string | null;
  lane: string | null;
  teen_ruled: boolean;
  work_channel: string | null;
  video_slot_at: number | null;
  video_url: string | null;
}

interface CalendarGrant {
  member_id: string;
  phone_hash: string;
  opportunity_id: string;
  network_id: string;
  meeting_at: Date;
  schedule_revision: number;
  issued_at: Date;
  expires_at: Date;
}

function calendarOwnerAccess(age: number | undefined, app: AppInfo): "adult" | "minor_friend" | "none" {
  if (canMatchInApp(age, app)) return "adult";
  if (age !== undefined && validAge(age) && isMinor(age) && canJoin(age) && age >= app.minJoinAge && teenFriendApp(app.id)) {
    return "minor_friend";
  }
  return "none";
}

function bookingAllowedForAccess(row: Booking, app: AppInfo, access: "adult" | "minor_friend" | "none"): boolean {
  if (access === "adult") return true;
  if (access !== "minor_friend") return false;
  if (!row.teen_ruled) return false;
  if (app.id === "friendship") return row.category === "friendship" || row.category === "social" || row.category === "hobby";
  if (app.id === "ntwrk") return row.lane === "Friend" || row.category === "friendship";
  return false;
}

function bookingStartMs(row: Booking): number {
  if (row.work_channel === "ScheduledVideo" && typeof row.video_slot_at === "number" && Number.isFinite(row.video_slot_at)) {
    return row.video_slot_at;
  }
  return row.meeting_at.getTime();
}

async function bookings(tx: SQL, app: AppInfo, networkId: string, memberId: string, now: number, id?: string) {
  return await tx<Booking[]>`select opp.id,opp.meeting_at,item->>'venue' as venue,item->>'venueArea' as venue_area,
    (item#>>'{plan,window,end}')::float8 as end_at,coalesce((item->>'scheduleRevision')::int,0) as revision,
    coalesce(item->'bookedTold' ? ${memberId},false) as booking_told,
    coalesce(nullif(item->>'city',''), ${networkCityOf(networkId)}) as city,
    item->>'category' as category,
    item->>'lane' as lane,
    (item ? 'teenRuleAt' and item->>'teenRuleAt' is not null) as teen_ruled,
    item#>>'{workIntro,channel}' as work_channel,
    (item#>>'{workIntro,videoSlotAt}')::float8 as video_slot_at,
    item#>>'{workIntro,videoUrl}' as video_url
    from network.opportunities opp
    join network.participations seat on seat.app_id=opp.app_id and seat.opportunity_id=opp.id and seat.member_id=${memberId}
    join network.network_state saved on saved.app_id=opp.app_id and saved.id=${networkId}
    join lateral jsonb_array_elements(saved.state->'opps') item on item->>'id'=opp.id
    where opp.app_id=${app.id} and opp.state='SCHEDULED' and opp.meeting_at>${new Date(now)}
      and seat.role='participant' and seat.status='confirmed' and item->>'stage'='scheduled'
      and (
        (coalesce(jsonb_typeof(item->'seat'),'null')<>'object' and coalesce(jsonb_typeof(item->'workIntro'),'null')<>'object')
        or item#>>'{workIntro,channel}'='ScheduledVideo'
      )
      ${id ? tx`and opp.id=${id}` : tx``}
    order by opp.meeting_at,opp.id`;
}

function eligible(row: Booking, now: number): boolean {
  const isVideo = row.work_channel === "ScheduledVideo";
  const hasPlace = isVideo ? !!row.video_url?.trim() : !!row.venue?.trim();
  const told = isVideo ? true : row.booking_told;
  return calendarMeetingEligible(true, true, true, told, hasPlace, bookingStartMs(row) - now);
}

async function calendarOwnerRestricted(tx: SQL, app: AppInfo, memberId: string, personId: string): Promise<boolean> {
  const [row] = await tx<{ restricted: boolean }[]>`select (
    exists (select 1 from platform.matching_ages a where a.app_id=${app.id} and a.member_id=${memberId}
      and (a.banned or a.staff_held or a.report_held or a.age_check_failed))
    or exists (select 1 from platform.person_safety_quarantine q where q.person_id=${personId} and q.active=true and q.cleared_at is null)
    or exists (select 1 from platform.age_check_carryovers c where c.person_id=${personId}::uuid and c.app_id=${app.id})
    or exists (select 1 from network.facets f where f.app_id=${app.id} and f.member_id=${memberId} and f.source='staff' and f.status='confirmed' and 'verify:age:fail'=any(f.tags))
  ) as restricted`;
  return row?.restricted === true;
}

export async function issueCalendarInvite(tx: SQL, accounts: Accounts, owner: MemberCommandOwner, networkId: string,
  request: CalendarRequest, origin: string, now: number): Promise<{ body: string; link?: string } | undefined> {
  const binding = await memberCommandOwner(tx, accounts, owner);
  if (!binding?.member || await calendarOwnerRestricted(tx, owner.app, owner.memberId, binding.person.id)) return;
  const access = calendarOwnerAccess(await accounts.lowestAge(owner.e164, binding.person), owner.app);
  if (access === "none") return;
  const memberCity = binding.member.home_city || networkCityOf(networkId);
  const rows = (await bookings(tx, owner.app, networkId, owner.memberId, now))
    .filter(row => bookingAllowedForAccess(row, owner.app, access));
  const wanted = rows.filter(row => {
    if (!eligible(row, now)) return false;
    if (!request.localStart) return true;
    const selectorCity = row.work_channel === "ScheduledVideo" ? memberCity : row.city;
    return localStart(bookingStartMs(row), selectorCity) === request.localStart;
  });
  const choice = calendarChoice(wanted.length);
  if (choice !== "PickBooking") return { body: choice === "AskForBooking" ? whichBookingPrompt(wanted[0]?.work_channel === "ScheduledVideo" ? memberCity : (wanted[0]?.city ?? networkCityOf(networkId))) : NO_BOOKING };
  const row = wanted[0]!;
  const startAtMs = bookingStartMs(row);
  const token = randomBytes(32).toString("base64url");
  const until = calendarInviteExpiresAt(now, startAtMs);
  await tx`insert into platform.calendar_invites(app_id,token_hash,member_id,phone_hash,network_id,opportunity_id,
    meeting_at,schedule_revision,issued_at,expires_at) values (${owner.app.id},${digest(token)},${owner.memberId},${accounts.phoneHash(owner.e164)},
    ${networkId},${row.id},${new Date(startAtMs)},${row.revision},${new Date(now)},${new Date(until)})`;
  const link = new URL(`${calendarInvitePath}?code=${token}`, origin).href;
  return { body: `Open this file to add your meeting to your calendar.\n${link}`, link };
}

async function currentCalendarInvite(tx: SQL, accounts: Accounts, app: AppInfo, token: string, clock: () => number, owner?: MemberCommandOwner) {
  if (!TOKEN.test(token)) return;
  const [grant] = await tx<CalendarGrant[]>`select member_id,phone_hash,opportunity_id,network_id,meeting_at,schedule_revision,issued_at,expires_at
    from platform.calendar_invites where app_id=${app.id} and token_hash=${digest(token)} and expires_at>${new Date(clock())}`;
  if (!grant || (owner && (owner.memberId !== grant.member_id || accounts.phoneHash(owner.e164) !== grant.phone_hash))) return;
  // The runtime updates this row before projecting changes to the booking and its member seats.
  const locked = await tx`select id from network.network_state where app_id=${app.id} and id=${grant.network_id} for share`;
  if (!locked.length) return;
  const phone = owner ? { e164: owner.e164 } : await accounts.byPhoneHash(grant.phone_hash);
  const binding = phone ? await memberCommandOwner(tx, accounts, { app, memberId: grant.member_id, e164: phone.e164 }) : undefined;
  const restricted = binding?.member ? await calendarOwnerRestricted(tx, app, grant.member_id, binding.person.id) : true;
  const access = phone && binding?.member && !restricted ? calendarOwnerAccess(await accounts.lowestAge(phone.e164, binding.person), app) : "none";
  const [rawCurrent] = access !== "none" ? await bookings(tx, app, grant.network_id, grant.member_id, clock(), grant.opportunity_id) : [];
  const current = rawCurrent && bookingAllowedForAccess(rawCurrent, app, access) ? rawCurrent : undefined;
  const currentOwner = access !== "none" && !!current;
  const now = clock();
  if (!current || !calendarDownloadAllowed(currentOwner, eligible(current, now), bookingStartMs(current) === grant.meeting_at.getTime(),
    current.revision === grant.schedule_revision, now, grant.expires_at.getTime())) return;
  return { current, issued: grant.issued_at.getTime(), memberId: grant.member_id };
}

export async function calendarReplyCurrent(tx: SQL, accounts: Accounts, owner: MemberCommandOwner, reply: string, clock: () => number): Promise<boolean> {
  if (reply === NO_BOOKING || isWhichBookingReply(reply)) {
    const binding = await memberCommandOwner(tx, accounts, owner);
    return !!binding?.member && !await calendarOwnerRestricted(tx, owner.app, owner.memberId, binding.person.id)
      && calendarOwnerAccess(await accounts.lowestAge(owner.e164, binding.person), owner.app) !== "none";
  }
  const pattern = isDevLoopbackAllowed()
    ? /\n(?:https:\/\/[^/\s]+|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)\/api\/calendar\/invite\?code=([A-Za-z0-9_-]{43})$/
    : /\nhttps:\/\/[^/\s]+\/api\/calendar\/invite\?code=([A-Za-z0-9_-]{43})$/;
  const link = reply.match(pattern)?.[1];
  return !!link && !!await currentCalendarInvite(tx, accounts, owner.app, link, clock, owner);
}

const utc = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");

export async function requestedCalendarFile(tx: SQL, accounts: Accounts, app: AppInfo, token: string, clock: () => number): Promise<Response> {
  const value = await currentCalendarInvite(tx, accounts, app, token, clock);
  const headers = { "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
  if (!value) return Response.json({ ok: false, error: "not_found" }, { status: 404, headers });
  const { current, issued, memberId } = value;
  const start = bookingStartMs(current);
  const isVideo = current.work_channel === "ScheduledVideo" && !!current.video_url?.trim();
  const videoUrl = isVideo ? current.video_url!.trim() : undefined;
  const location = videoUrl ?? [current.venue, current.venue_area].filter(Boolean).join(", ");
  if (checkMeetupIcsLeaks({ summary: "The Network meeting", location, ...(videoUrl ? { leakOptions: { contactAllow: [videoUrl] } } : {}) }).length) {
    return Response.json({ ok: false, error: "not_found" }, { status: 404, headers });
  }
  const endAt = current.end_at && current.end_at > start
    ? current.end_at
    : isVideo
      ? start + 30 * 60_000
      : undefined;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//The Network//Meeting//EN", "BEGIN:VEVENT",
    `UID:${digest(`${app.id}:${current.id}:${memberId}`)}@${app.domain}`, `DTSTAMP:${utc(issued)}`, `DTSTART:${utc(start)}`,
    ...(endAt ? [`DTEND:${utc(endAt)}`] : []),
    `SEQUENCE:${current.revision}`, "SUMMARY:The Network meeting", `LOCATION:${escapeIcsText(location)}`,
    ...(videoUrl ? [`URL:${videoUrl}`] : []),
    "END:VEVENT", "END:VCALENDAR", ""];
  return new Response(lines.map(foldIcsLine).join("\r\n"), { headers: { ...headers, "content-type": "text/calendar; charset=utf-8", "content-disposition": 'attachment; filename="network-meeting.ics"' } });
}
