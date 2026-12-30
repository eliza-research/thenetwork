import type { SQL } from "@thenetwork/core/runtime/postgres";
import { peerContactSeatStatuses, peerContactTypes, queuedPeerContactPolicy } from "@thenetwork/core/rules/outboundAdmission";
import { friendshipVerifyPasses } from "@thenetwork/core/rules/friendIntroAge";
import { storedTeenStatus } from "./teen-roster.ts";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isCleanToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !CONTROL_CHAR_RE.test(value);
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && !Number.isNaN(new Date(value).getTime());
}

function peerRosters(tx: SQL, app: string, recipient: string, ids: string[]) {
  return tx`select msg.id as message_id, member.id as member_id, member.person_id
    from network.messages msg
    join lateral (
      select msg.member_id
      union select unnest(msg.booking_roster_member_ids)
      union select seat.member_id from network.participations seat
        where msg.booking_roster_member_ids is null and seat.app_id=msg.app_id and seat.opportunity_id=msg.opportunity_id
          and seat.role='participant' and seat.status in ${tx(peerContactSeatStatuses)}
    ) roster on true
    join network.members member on member.app_id=msg.app_id and member.id=roster.member_id
    where msg.app_id=${app} and msg.id in ${tx(ids)} and msg.member_id=${recipient}
      and msg.direction='outbound' and msg.opportunity_id is not null and msg.type in ${tx(peerContactTypes)}`;
}

async function friendshipStaffVerified(tx: SQL, roster: string[], now: number): Promise<boolean> {
  const uniqueRoster = [...new Set(roster)];
  if (!uniqueRoster.length || !isValidTimestamp(now)) return false;
  const at = new Date(now);
  const passes = await tx`select member_id from network.facets
    where app_id='friendship' and member_id in ${tx(uniqueRoster)} and source='staff' and status='confirmed'
      and (valid_from is null or valid_from <= ${at}) and (valid_to is null or valid_to >= ${at})
      and ((id=member_id || ':verify:age' and 'verify:age:pass'=any(tags) and not ('verify:age:fail'=any(tags)))
        or (id=member_id || ':verify:liveness' and 'verify:liveness:pass'=any(tags) and not ('verify:liveness:fail'=any(tags))))
    order by member_id, id for share`;
  return passes.length === 2 * uniqueRoster.length;
}

/** Take the same state/person order as the writer, before the queue pins its recipient. */
export async function lockPeerOpportunityContact(tx: SQL, app: string, runtime: string, recipient: string, id: string): Promise<void> {
  if (!isCleanToken(app) || !isCleanToken(runtime) || !isCleanToken(recipient) || !isCleanToken(id)) return;
  const [saved] = await tx`select saved.id from network.network_state saved
    join network.messages msg on msg.app_id=saved.app_id and msg.id=${id}
    where saved.id=${runtime} and msg.app_id=${app} and msg.member_id=${recipient}
      and msg.direction='outbound' and msg.opportunity_id is not null and msg.type in ${tx(peerContactTypes)} for share of saved`;
  if (!saved) return;
  await tx`select person.id from platform.people person
    where person.id in (select person_id from (${peerRosters(tx, app, recipient, [id])}) roster)
    order by person.id for update`;
}

/** Recheck participant authority in the provider claim or signed handoff transaction. */
export async function peerOpportunityContactRestricted(tx: SQL, app: string, recipient: string, ids: string[], now: number): Promise<boolean> {
  if (!Array.isArray(ids)) return true;
  if (!ids.length) return false;
  if (!isCleanToken(app) || !isCleanToken(recipient) || !isValidTimestamp(now) || ids.some(id => !isCleanToken(id))) {
    return true;
  }
  const uniqueIds = [...new Set(ids)];
  const messages = await tx<{ id: string; opportunity_id: string; booking_roster_member_ids: string[] | null }[]>`
    select msg.id, msg.opportunity_id, msg.booking_roster_member_ids from network.messages msg
    where msg.app_id=${app} and msg.id in ${tx(uniqueIds)} and msg.member_id=${recipient} and msg.direction='outbound'
      and msg.opportunity_id is not null and msg.type in ${tx(peerContactTypes)} order by msg.opportunity_id, msg.id`;
  const rosters = await peerRosters(tx, app, recipient, uniqueIds);
  for (const message of messages) {
    const roster = [...new Set(rosters.filter(r => r.message_id === message.id).map(r => String(r.member_id)))];
    const rosterSet = new Set(roster);
    if (!rosterSet.has(recipient)) return true;
    if (message.booking_roster_member_ids !== null) {
      if (message.booking_roster_member_ids.length === 0) return true;
      for (const namedId of message.booking_roster_member_ids) {
        if (!isCleanToken(namedId) || !rosterSet.has(namedId)) return true;
      }
    }
    const teen = await storedTeenStatus(tx, app, message.opportunity_id, now, roster);
    if (teen.status === "failed" || (teen.status === "unmarked" && teen.minor)) return true;
    if (app === "friendship") {
      const verified = !teen.contactMinor && roster.length > 0 && await friendshipStaffVerified(tx, roster, now);
      if (!friendshipVerifyPasses(teen.contactMinor, teen.status === "current", verified, teen.ageFailed, teen.agePassed)) return true;
    }
  }
  const [row] = await tx<{ blocked: boolean; restricted: boolean }[]>`with roster as (${peerRosters(tx, app, recipient, uniqueIds)})
    select exists (
      select 1 from roster a join roster b on b.message_id=a.message_id and a.member_id<b.member_id
      where exists (select 1 from network.edges edge where edge.app_id=${app} and edge.type='blocked'
        and ((edge.from_id=a.member_id and edge.to_id=b.member_id) or (edge.from_id=b.member_id and edge.to_id=a.member_id)))
      or exists (select 1 from platform.person_blocks block
        where (block.from_person=a.person_id and block.to_person=b.person_id) or (block.from_person=b.person_id and block.to_person=a.person_id))
    ) as blocked, exists (select 1 from roster join platform.matching_ages authority
      on authority.app_id=${app} and authority.member_id=roster.member_id
      where authority.banned or authority.staff_held or authority.report_held) as restricted`;
  return queuedPeerContactPolicy(row?.blocked === true, row?.restricted === true) !== "Proceed";
}
