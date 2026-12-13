import { DAY, isAppId, isCity, type ParticipationState, type Preferences } from "@thenetwork/core";
import { gatheringFollowupWindowMs } from "@thenetwork/core/rules/monthlyGatheringFollowup";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { AppInfo } from "@thenetwork/platform/apps";
import { sameGatheringRepeatSource, type GatheringRepeatSource, type NetworkState } from "../src/network.ts";
import { gatheringRepeatSourcesForEvent, type FollowupAccounts, type GatheringFollowupRecipient } from "./monthly-gathering-followup.ts";
import { gatheringRsvpKey } from "./monthly-gathering-rsvp.ts";
import { birthColumns, birthFieldsOf, effectiveAgeOf, effectiveParticipation, type AgeRow } from "./snapshot.ts";
import { storedAgeReading } from "./teen-roster.ts";

interface MemberAdmission {
  id: string;
  prefs: Partial<Preferences> | null;
  participation_state: ParticipationState;
  participation_window: unknown;
  opted_out: boolean;
}

interface AuthorityRow extends AgeRow {
  id: string;
  banned: boolean;
  staff_held: boolean;
  report_held: boolean;
  minor_signal_at: Date | null;
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_TIMESTAMP_MS = 253_402_300_799_999;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;

function validTimestamp(at: number): boolean {
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= MAX_TIMESTAMP_MS;
}

function cleanToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !CONTROL_CHAR.test(value) && !LONE_SURROGATE.test(value);
}

function validSource(source: unknown): source is GatheringRepeatSource {
  if (!source || typeof source !== "object" || Array.isArray(source)) return false;
  const candidate = source as Partial<GatheringRepeatSource>;
  return typeof candidate.gatheringId === "string" && UUID.test(candidate.gatheringId)
    && typeof candidate.groupReviewId === "string" && UUID.test(candidate.groupReviewId)
    && typeof candidate.revision === "number" && Number.isSafeInteger(candidate.revision) && candidate.revision >= 1
    && gatheringRsvpKey(candidate.gatheringId, String(candidate.revision))?.id === candidate.gatheringId
    && Array.isArray(candidate.members) && candidate.members.length === 2
    && cleanToken(candidate.members[0]) && cleanToken(candidate.members[1])
    && candidate.members[0] < candidate.members[1]
    && Buffer.compare(Buffer.from(candidate.members[0], "utf8"), Buffer.from(candidate.members[1], "utf8")) < 0
    && typeof candidate.consentVersion === "string" && /^[0-9a-f]{64}$/.test(candidate.consentVersion);
}

function validRecipient(source: GatheringRepeatSource, recipient?: GatheringFollowupRecipient): boolean {
  if (recipient === undefined) return true;
  return !!recipient && typeof recipient === "object" && !Array.isArray(recipient)
    && cleanToken(recipient.memberId) && cleanToken(recipient.e164) && source.members.includes(recipient.memberId);
}

function validState(state: unknown): state is NetworkState {
  if (!state || typeof state !== "object" || Array.isArray(state)) return false;
  const candidate = state as Partial<NetworkState>;
  return Array.isArray(candidate.members) && candidate.members.every(member => !!member && typeof member === "object")
    && Array.isArray(candidate.declinedIds) && Array.isArray(candidate.blocks) && Array.isArray(candidate.avoid)
    && (candidate.declined === undefined || Array.isArray(candidate.declined))
    && (candidate.trust === undefined || Array.isArray(candidate.trust))
    && (candidate.reports === undefined || Array.isArray(candidate.reports));
}

// Scoped strictly to the requested (appId, `${appId}:${city}`) row so unrelated city rows cannot block matches.
async function loadValidState(tx: SQL, appId: string, city: string, provided?: NetworkState): Promise<NetworkState | undefined> {
  const [row] = await tx<{ state: unknown; members_array: boolean }[]>`select state,
      jsonb_typeof(state->'members') = 'array' as members_array
    from network.network_state where app_id=${appId} and id=${`${appId}:${city}`}`;
  if (row && !row.members_array) return undefined;
  const resolved = provided ?? row?.state;
  return validState(resolved) ? resolved : undefined;
}

function storedPairCurrent(state: NetworkState, pair: readonly [string, string], now: number): boolean {
  if (pair.some(id => {
    const member = state.members.find(candidate => candidate.id === id);
    return !member || member.onlyWhenAsked || member.state === "paused";
  })) return false;
  const key = pair[0] < pair[1] ? `${pair[0]}|${pair[1]}` : `${pair[1]}|${pair[0]}`;
  return !(state.declined ?? []).some(entry =>
    Array.isArray(entry) && entry[0] === key && typeof entry[1] === "number" && entry[1] > now - 60 * DAY);
}

async function allowedAuthorityMembers(tx: SQL, appId: string, city: string, ids: readonly string[], state: NetworkState, now: number): Promise<Set<string>> {
  const unique = [...new Set(ids.filter(cleanToken))];
  if (!unique.length) return new Set();
  const rows = await tx<AuthorityRow[]>`select m.id, a.age as matching_age,
      ((m.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not coalesce(a.signup_age_observed, false)) as age_missing,
      ${birthColumns(tx)}, a.banned, a.staff_held, a.report_held, a.minor_signal_at
    from network.members m
    left join platform.people p on p.id=m.person_id
    join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
    where m.app_id=${appId} and m.account_status='active' and not m.opted_out and m.home_city=${city}
      and m.id=any(${tx.array(unique, "TEXT")})`;
  const allowed = new Set<string>();
  for (const row of rows) {
    if (row.banned || row.staff_held || row.report_held) continue;
    const stored = state.members.find(member => member.id === row.id);
    const fields = birthFieldsOf(row, now);
    const reading = storedAgeReading(
      effectiveAgeOf(row, now),
      stored ?? {},
      fields.ageConflict === true,
      row.minor_signal_at ? new Date(row.minor_signal_at).getTime() : undefined,
    );
    if (reading.adult && !reading.signal) allowed.add(row.id);
  }
  return allowed;
}

export async function currentGatheringRepeatSources(tx: SQL, accounts: FollowupAccounts, app: AppInfo, now: number, state?: NetworkState, city = "nyc"): Promise<GatheringRepeatSource[]> {
  if (!isAppId(app.id) || !isCity(city) || !validTimestamp(now)) return [];
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const events = await tx<{ id: string; revision: number; city: string }[]>`select event.id,event.revision,event.city from network.monthly_gatherings event
    where event.app_id=${app.id} and event.city=${city} and event.status='approved'
      and event.ends_at>${new Date(now - gatheringFollowupWindowMs)} and event.ends_at<=${new Date(now)}
      and exists (select 1 from network.monthly_gathering_followup_choices choice where choice.app_id=event.app_id
        and choice.gathering_id=event.id and choice.revision=event.revision and choice.wanted)
    order by event.ends_at,event.id`;
  if (!events.length) return [];
  const resolvedState = await loadValidState(tx, app.id, city, state);
  if (!resolvedState) return [];
  const result: GatheringRepeatSource[] = [];
  for (const event of events) result.push(...await gatheringRepeatSourcesForEvent(tx, accounts, app, event, now, { state: resolvedState }));
  if (!result.length) return [];
  const allowed = await allowedAuthorityMembers(tx, app.id, city, result.flatMap(source => source.members), resolvedState, now);
  return result.filter(source => source.members.every(id => allowed.has(id)));
}

export async function lockGatheringMatchSource(tx: SQL, app: AppInfo, source: GatheringRepeatSource): Promise<void> {
  if (!isAppId(app.id) || !validSource(source)) return;
  const [event] = await tx`select id from network.monthly_gatherings where app_id=${app.id}
    and id=${source.gatheringId} and revision=${source.revision} for share`;
  if (!event) return;
  await tx`select person.id from platform.people person join network.members member on member.person_id=person.id
    where member.app_id=${app.id} and member.id=any(${tx.array(source.members, "TEXT")}) order by person.id for update of person`;
  await tx`select id from network.members where app_id=${app.id} and id=any(${tx.array(source.members, "TEXT")}) order by id for share`;
  await tx`select membership.member_id from platform.memberships membership
    join network.members member on member.app_id=membership.app_id and member.id=membership.member_id and member.person_id=membership.person_id
    join platform.phone_identities phone on phone.person_id=membership.person_id
    where membership.app_id=${app.id} and membership.member_id=any(${tx.array(source.members, "TEXT")})
    order by membership.person_id,phone.e164 for share of membership,phone`;
}

export async function gatheringMatchSourceCurrent(tx: SQL, accounts: FollowupAccounts, app: AppInfo, source: GatheringRepeatSource,
  now: number, recipient?: GatheringFollowupRecipient, state?: NetworkState): Promise<boolean> {
  if (!isAppId(app.id) || !validTimestamp(now) || !validSource(source) || !validRecipient(source, recipient)) return false;
  const [event] = await tx<{ city: string }[]>`select city from network.monthly_gatherings
    where app_id=${app.id} and id=${source.gatheringId} and revision=${source.revision}`;
  if (!event || !isCity(event.city)) return false;
  const city = event.city;
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const stored = await loadValidState(tx, app.id, city, state);
  if (!stored || !storedPairCurrent(stored, source.members, now)) return false;
  const members = await tx<MemberAdmission[]>`select id,prefs,participation_state,participation_window,opted_out from network.members
    where app_id=${app.id} and account_status='active' and not opted_out and home_city=${city} and id=any(${tx.array(source.members,"TEXT")})`;
  if (members.length !== 2 || members.some(({ prefs, ...member }) => !prefs || prefs.onlyWhenAsked
    || !Array.isArray(prefs.categoriesOptIn) || !prefs.categoriesOptIn.includes("social")
    || !Array.isArray(prefs.formats) || !prefs.formats.includes("one_to_one") || effectiveParticipation(member, now).state === "paused")) return false;
  const allowed = await allowedAuthorityMembers(tx, app.id, city, source.members, stored, now);
  if (allowed.size !== 2) return false;

  const latest = await gatheringRepeatSourcesForEvent(tx, accounts, app, { id: source.gatheringId, revision: source.revision },
    now, { state: stored, expected: source, recipient });
  return latest.length === 1 && sameGatheringRepeatSource(latest[0]!, source);
}
