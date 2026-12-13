import { canBeMatched } from "@thenetwork/core";
import type { QueueRow, RecipientCheck } from "../../blooio/src/outbound-queue.ts";
import { publicEventClaimAllowed, publicEventMemberAllowsMatch, publicEventRevisionMatches } from "../../core/src/generated/publicEventCatalog.ts";
import { listedEventMinimumAge } from "../../core/src/public-event-age.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { reviewApproved, type NetworkState } from "../src/network.ts";
import { publicEventRevision } from "../src/public-event-revision.ts";
import { lockPublicEventCatalog, readPublicEvents } from "./public-events.ts";
import { birthColumns, birthFieldsOf, effectiveAgeOf, type AgeRow } from "./snapshot.ts";

const MAX_TIMESTAMP_MS = 253_402_300_799_999;
const validTimestamp = (at: number): boolean => Number.isSafeInteger(at) && at >= 0 && at <= MAX_TIMESTAMP_MS;

interface EventContact {
  opportunity: NetworkState["opps"][number];
  member_id: string;
  type: "probe" | "plan_probe" | "scheduling" | "proposal" | "reminder";
  body: string | null;
}

async function eventContact(tx: SQL, row: QueueRow, runtimeId: string, lock: boolean): Promise<EventContact | undefined> {
  if (!row.oppId || !row.memberId) return;
  const [contact] = await tx<EventContact[]>`select item.value as opportunity,msg.member_id,msg.type,msg.body
    from network.network_state saved
    join network.messages msg on msg.app_id=saved.app_id and msg.id=${row.id}
    join lateral jsonb_array_elements(case when jsonb_typeof(saved.state->'opps')='array' then saved.state->'opps' else '[]'::jsonb end) item(value)
      on jsonb_typeof(item.value)='object' and item.value->>'id'=msg.opportunity_id
    where saved.id=${runtimeId} and saved.app_id=${row.app} and msg.opportunity_id=${row.oppId}
      and msg.member_id=${row.memberId} and msg.direction='outbound'
      and msg.type in ('probe','plan_probe','scheduling','proposal','reminder') and item.value ? 'publicEventRevision'
    ${lock ? tx`for share of saved` : tx``}`;
  return contact;
}
export async function lockPublicEventContact(tx: SQL, row: QueueRow, runtimeId: string): Promise<void> {
  if (await eventContact(tx, row, runtimeId, true)) await lockPublicEventCatalog(tx);
}
export async function publicEventContactAdmission(tx: SQL, row: QueueRow, runtimeId: string, city: string, now: number): Promise<RecipientCheck> {
  const contact = await eventContact(tx, row, runtimeId, false);
  if (!contact) return { ok: true };
  const refused: RecipientCheck = { ok: false, reason: "public_event_changed" };
  if (!validTimestamp(now)) return refused;
  const { opportunity: opp, member_id: recipient, type, body } = contact;
  const eventId = opp.plan?.eventId ?? opp.anchor?.id;
  if (typeof eventId !== "string" || !eventId || typeof opp.publicEventRevision !== "string" || !opp.publicEventRevision
    || !Array.isArray(opp.participants) || !Array.isArray(opp.status)) return refused;
  const bookingNotice = type === "proposal" || type === "reminder";
  const lateInvite = type === "plan_probe" && opp.stage === "scheduled" && opp.planRun?.answers?.[recipient] === "pending";
  const status = new Map(opp.status.filter((entry): entry is [string, NetworkState["opps"][number]["status"][number][1]] =>
    Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && typeof entry[1] === "string"));
  const participants = [...new Set(opp.participants.filter((id): id is string => typeof id === "string" && id.length > 0))].filter(id => {
    const current = status.get(id);
    if (bookingNotice || lateInvite) return current === "yes" || (lateInvite && id === recipient);
    return current === "queued" || current === "probing" || current === "available" || current === "yes";
  });
  const expectedStage = bookingNotice || lateInvite ? "scheduled" : "probing";
  const exactContact = body === row.text && participants.length >= 2 && participants.includes(recipient) && reviewApproved(opp.review)
    && opp.stage === expectedStage;
  if (!exactContact) return refused;
  const [event] = await readPublicEvents(tx, now, city, eventId);
  if (!event || !publicEventRevisionMatches(opp.publicEventRevision, publicEventRevision(event))) return refused;

  const minimumAge = listedEventMinimumAge(event);
  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const members = await tx<(AgeRow & {
    banned: boolean; staff_held: boolean; report_held: boolean; minor_signal_at: Date | null;
    prefs: { categoriesOptIn?: unknown; formats?: unknown } | null;
  })[]>`
    select a.age as matching_age,
      ((m.age is null or p.id is null or p.lowest_age is null) and a.birth_date is null and not coalesce(a.signup_age_observed, false)) as age_missing,
      ${birthColumns(tx)}, a.banned, a.staff_held, a.report_held, a.minor_signal_at, m.prefs
    from network.members m
    left join platform.people p on p.id=m.person_id
    join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
    where m.app_id=${row.app} and m.id=any(${tx.array(participants, "TEXT")}) and m.account_status='active' and not m.opted_out`;
  const participantsEligible = members.length === participants.length && members.every(member => {
    const age = effectiveAgeOf(member, now);
    const birth = birthFieldsOf(member, now);
    const adult = !member.banned && !member.staff_held && !member.report_held && member.minor_signal_at === null && !birth.ageConflict && canBeMatched(age);
    return publicEventMemberAllowsMatch(
      adult, (age ?? -1) >= minimumAge, Array.isArray(member.prefs?.categoriesOptIn) && member.prefs.categoriesOptIn.includes(opp.category),
      Array.isArray(member.prefs?.formats) && member.prefs.formats.includes("event"),
    );
  });
  return publicEventClaimAllowed(true, exactContact, participantsEligible) ? { ok: true } : refused;
}
