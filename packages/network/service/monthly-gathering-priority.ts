import { isAppId, isCity } from "@thenetwork/core";
import { gatheringRsvpWindow } from "@thenetwork/core/rules/monthlyGatheringRsvp";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { Accounts } from "@thenetwork/platform/accounts";
import type { AppInfo } from "@thenetwork/platform/apps";
import { currentGatheringMember, rankGatheringInvitees, type GatheringRsvpKey } from "./monthly-gathering-rsvp.ts";
import type { NetworkRuntime } from "./runtime.ts";

const GATHERING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL_OR_SURROGATE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const MAX_REVISION = 2_147_483_647;
const MAX_TIMESTAMP_MS = 253_402_300_799_999;

const validMemberId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value && !CONTROL_OR_SURROGATE.test(value);

const validTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMESTAMP_MS;

const validKey = (key: GatheringRsvpKey): boolean =>
  typeof key?.id === "string" && GATHERING_ID.test(key.id) && Number.isSafeInteger(key.revision) && key.revision >= 1 && key.revision <= MAX_REVISION;

interface GatheringRow {
  status: string;
  revision: number;
  capacity: number;
  reviewed_at: Date | null;
  starts_at: Date;
  ends_at: Date;
}

interface MemberPhones { id: string; phones: string[] }
export async function eligibleGatheringInvitees(tx: SQL, accounts: Pick<Accounts, "activeMembership" | "lowestAge">,
  app: AppInfo, key: GatheringRsvpKey, ranked: readonly string[], capacity: number, now: number, city = "nyc"): Promise<string[]> {
  if (!isAppId(app.id) || !isCity(city) || !validKey(key) || !Number.isSafeInteger(capacity) || capacity <= 0 || !validTimestamp(now) || !ranked.length) return [];
  const uniqueRanked: string[] = [];
  const seen = new Set<string>();
  for (const id of ranked) {
    if (validMemberId(id) && !seen.has(id)) {
      seen.add(id);
      uniqueRanked.push(id);
    }
  }
  if (!uniqueRanked.length) return [];
  const members = await tx<MemberPhones[]>`select m.id,array_agg(p.e164 order by p.e164) as phones
    from network.members m join platform.phone_identities p on p.person_id=m.person_id and p.hold is null
    where m.app_id=${app.id} and m.home_city=${city} and m.account_status='active' and not m.opted_out
      and m.id=any(${tx.array(uniqueRanked, "TEXT")})
      and not exists (select 1 from network.monthly_gathering_rsvps r
        where r.app_id=m.app_id and r.member_id=m.id and r.gathering_id=${key.id} and r.revision=${key.revision})
    group by m.id`;
  const phones = new Map(members.map(member => [member.id, member.phones]));
  const result: string[] = [];
  for (const memberId of uniqueRanked) {
    if (result.length >= capacity) break;
    for (const e164 of phones.get(memberId) ?? []) {
      if (!await currentGatheringMember(tx, accounts, { app, e164, memberId }, city, now)) continue;
      result.push(memberId);
      break;
    }
  }
  return result;
}
export async function readGatheringInvitees(rt: NetworkRuntime, accountsFor: (tx: SQL) => Pick<Accounts, "activeMembership" | "lowestAge">,
  key: GatheringRsvpKey, now: () => number): Promise<string[] | undefined> {
  const { app } = rt;
  const city = rt.city || "nyc";
  if (!isAppId(app.id) || !isCity(city) || !validKey(key)) return;
  const currentEvent = async (tx: SQL, at: number) => {
    const [event] = await tx<GatheringRow[]>`select status,revision,capacity,reviewed_at,starts_at,ends_at
      from network.monthly_gatherings where app_id=${app.id} and city=${city} and id=${key.id}`;
    const reviewedAt = event?.reviewed_at?.getTime() ?? 0;
    const startsAt = event?.starts_at.getTime() ?? 0;
    const endsAt = event?.ends_at.getTime() ?? 0;
    if (!event || !validTimestamp(reviewedAt) || !validTimestamp(startsAt) || !validTimestamp(endsAt)
      || !gatheringRsvpWindow(event.status === "approved", event.revision === key.revision, false,
        reviewedAt, startsAt, endsAt, at, at)) return;
    return event;
  };
  const startedAt = now();
  if (!validTimestamp(startedAt) || !await rt.scoped(tx => currentEvent(tx, startedAt))) return;
  const rankedAt = now();
  if (!validTimestamp(rankedAt) || rankedAt < startedAt) return;
  const ranked = await rt.readState(net => rankGatheringInvitees(net.gatheringPriorityEvidence(rankedAt)));
  return rt.scoped(async tx => {
    const checkedAt = now();
    if (!validTimestamp(checkedAt) || checkedAt < rankedAt) return;
    const event = await currentEvent(tx, checkedAt);
    if (!event) return;
    const result = await eligibleGatheringInvitees(tx, accountsFor(tx), app, key, ranked, event.capacity, checkedAt, city);
    const completedAt = now();
    return validTimestamp(completedAt) && completedAt >= checkedAt && completedAt < event.starts_at.getTime() ? result : undefined;
  });
}
