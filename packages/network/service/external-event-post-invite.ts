import {
  buildPostEventExternalInviteMessage,
  detectExternalPromptInjection,
  isMinor,
  LeakGuard,
  localParts,
  timeZoneOf,
} from "@thenetwork/core";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { Accounts } from "@thenetwork/platform/accounts";
import { ageRecordOf } from "@thenetwork/platform/age";
import type { AppId } from "@thenetwork/platform/apps";
import { resolveConsent } from "@thenetwork/platform/consent";
import { canBeMatched } from "../../core/src/policy.ts";
import { lumaContactEligible } from "./luma-rsvp-review.ts";
import {
  markExternalEventRsvpInvited,
  type CompletedEventPostInviteCandidate,
} from "./meetup-store.ts";
import { currentStaffHold } from "./staff-safety-holds.ts";

interface LockedPostEventRsvp {
  rsvp_id: string;
  event_id: string;
  city: string;
  title: string;
  event_status: string;
  end_at: Date | string;
  venue_name: string | null;
  platform: string;
  first_name: string;
  stated_age: number;
  rsvp_status: string;
  network_vouched: boolean;
  safety_flag: boolean;
  invite_attempts: number;
  invited_at: Date | string | null;
  luma_review_phone_hash: string | null;
  contact_hash: string | null;
  screening_answer: string | null;
}

interface PostEventContactGuards {
  optedOut: boolean;
  banned: boolean;
  safetyFlag: boolean;
  alreadyMember: boolean;
  effectiveAge: number;
}

async function lockPostEventRsvp(
  tx: SQL,
  appId: AppId,
  rsvpId: string,
): Promise<LockedPostEventRsvp | undefined> {
  const [locked] = await tx<LockedPostEventRsvp[]>`
    select
      r.id as rsvp_id,
      e.id as event_id,
      e.city,
      e.title,
      e.status as event_status,
      e.end_at,
      v.name as venue_name,
      r.platform,
      r.first_name,
      r.stated_age,
      r.status as rsvp_status,
      r.network_vouched,
      r.safety_flag,
      r.invite_attempts,
      r.invited_at,
      r.luma_review_phone_hash,
      r.contact_hash,
      r.screening_answer
    from platform.external_event_rsvps r
    join platform.external_events e on e.id = r.event_id
    left join platform.venues v on v.id = e.venue_id
    where r.id = ${rsvpId}
      and e.app_id = ${appId}
    for update of r, e
  `;
  return locked;
}

async function evaluatePostEventContactGuards(
  tx: SQL,
  accounts: Accounts,
  appId: AppId,
  contactHashes: readonly string[],
  statedAge: number,
  now: number,
): Promise<PostEventContactGuards> {
  let optedOut = false;
  let banned = false;
  let safetyFlag = false;
  let alreadyMember = false;
  let effectiveAge = statedAge;

  for (const hash of contactHashes) {
    const binding = await accounts.store.findPhoneByHash(hash);
    if (binding?.hold != null) safetyFlag = true;
    const e164 = binding?.e164;
    if (e164 && await accounts.held(e164)) safetyFlag = true;
    const person = e164 ? await accounts.personFor(e164) : undefined;
    if (person && e164) {
      const [livePerson] = await tx`
        select id from platform.people where id = ${person.id}::uuid and deleted_at is null for share
      `;
      if (!livePerson) safetyFlag = true;
    }

    const standing = await accounts.store.ageStanding(person?.id ?? null, hash);
    const ageRec = ageRecordOf(standing, now, false);
    if (ageRec.ageConflict) safetyFlag = true;
    if (ageRec.age !== undefined && ageRec.age < effectiveAge) effectiveAge = ageRec.age;
    if (await accounts.store.isSuppressed(hash)) optedOut = true;
    if (await accounts.store.isBanned(hash, person?.id)) banned = true;
    if (e164 && resolveConsent(await accounts.store.lastConsent(e164, appId)) === "opted_out") optedOut = true;

    const [extSup] = await tx`
      select 1 from platform.external_prospect_suppressions
      where (dedupe_hash = ${hash} or phone_hash = ${hash})
        and (permanent = true or suppress_until is null or suppress_until > ${new Date(now)})
      limit 1
    `;
    if (extSup) optedOut = true;

    const prospects = await tx<{
      consent_state: string | null;
      held: boolean;
      red_flagged: boolean;
      converted_member_id: string | null;
    }[]>`
      select consent_state, held, red_flagged, converted_member_id
      from platform.external_prospects
      where phone_hash = ${hash} or contact_hash = ${hash} or dedupe_hash = ${hash}
    `;
    for (const pr of prospects) {
      if (pr.converted_member_id !== null) alreadyMember = true;
      if (pr.consent_state === "declined" || pr.consent_state === "stopped") optedOut = true;
      if (pr.consent_state === "banned") banned = true;
      if (pr.held || pr.red_flagged) safetyFlag = true;
    }

    if (person) {
      const hold = await currentStaffHold(tx, appId, person.id);
      if (hold.local || hold.global) safetyFlag = true;
      if (await accounts.activeSafetyQuarantine(person.id) || await accounts.store.minorSignalOpen(person.id)) {
        safetyFlag = true;
      }
      const [reportHold] = await tx`
        select 1 from platform.report_safety_carryovers where person_id = ${person.id}::uuid and app_id = ${appId} limit 1
      `;
      if (reportHold) safetyFlag = true;
      const [ageCarry] = await tx`
        select 1 from platform.age_check_carryovers where person_id = ${person.id}::uuid limit 1
      `;
      if (ageCarry) safetyFlag = true;

      const memRows = await tx<{ app_id: string; state: string; review: string | null }[]>`
        select app_id, state, review from platform.memberships where person_id = ${person.id}::uuid
      `;
      for (const mem of memRows) {
        if (mem.review != null) safetyFlag = true;
        if (mem.app_id === appId && (mem.state === "active" || mem.state === "onboarding" || mem.state === "paused")) {
          alreadyMember = true;
        }
        if (mem.app_id === appId && mem.state === "restricted") safetyFlag = true;
      }

      const memberRows = await tx<{
        account_status: string | null;
        opted_out: boolean;
        matching_age: number | null;
        minor_signal_at: Date | string | null;
        banned: boolean;
        staff_held: boolean;
        report_held: boolean;
        age_check_failed: boolean;
        age_conflict: boolean;
        age_verify_failed: boolean;
      }[]>`
        select m.account_status, m.opted_out, a.age as matching_age, a.minor_signal_at,
          coalesce(a.banned, false) as banned,
          coalesce(a.staff_held, false) as staff_held,
          coalesce(a.report_held, false) as report_held,
          coalesce(a.age_check_failed, false) as age_check_failed,
          (greatest(a.birth_lower, a.floor_birth_lower) is not null
            and least(a.birth_upper, a.floor_birth_upper) is not null
            and greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)) as age_conflict,
          exists (
            select 1 from network.facets f
            where f.app_id = m.app_id and f.member_id = m.id
              and f.status = 'confirmed' and 'verify:age:fail' = any(f.tags)
          ) as age_verify_failed
        from network.members m
        left join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
        where m.app_id = ${appId} and m.person_id = ${person.id}::uuid
      `;
      for (const m of memberRows) {
        if (m.opted_out) optedOut = true;
        if (m.banned) banned = true;
        if (m.minor_signal_at !== null || m.staff_held || m.report_held || m.age_check_failed || m.age_conflict || m.age_verify_failed || m.account_status === "restricted") {
          safetyFlag = true;
        }
        if (m.account_status === "active" || m.account_status === "onboarding" || m.account_status === "paused") {
          alreadyMember = true;
        }
        if (m.matching_age != null && Number(m.matching_age) < effectiveAge) {
          effectiveAge = Number(m.matching_age);
        }
      }
    }

    if (!await lumaContactEligible({ tx, accounts, app: appId, phoneHash: hash, statedAge: effectiveAge, nowMs: now })) {
      safetyFlag = true;
    }
  }

  return { optedOut, banned, safetyFlag, alreadyMember, effectiveAge };
}

export async function stagePostEventExternalInvite(input: {
  sql: SQL;
  accountsFor: (tx: SQL) => Accounts;
  appId: AppId;
  fallbackCity: string;
  domain: string;
  candidate: CompletedEventPostInviteCandidate;
  now: number;
  log: (msg: string) => void;
}): Promise<boolean> {
  const { sql, accountsFor, appId, fallbackCity, domain, candidate: c, now, log } = input;
  if (!c.networkVouched || c.safetyFlag || c.inviteAttempts > 0 || !canBeMatched(c.statedAge) || isMinor(c.statedAge) || c.statedAge > 120) {
    return false;
  }

  return sql.begin(async tx => {
    await tx`select set_config('app.app_id', ${appId}, true)`;
    await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
    const locked = await lockPostEventRsvp(tx, appId, c.rsvpId);
    if (!locked) return false;

    const eventCompleted = locked.event_status === "completed"
      || ((locked.event_status === "published" || locked.event_status === "active") && new Date(locked.end_at).getTime() <= now);
    const rsvpOk = locked.rsvp_status === "approved" || locked.rsvp_status === "attended";
    const statedAge = Number(locked.stated_age);
    if (!eventCompleted || !rsvpOk || locked.network_vouched !== true || locked.safety_flag === true
      || Number(locked.invite_attempts) > 0 || locked.invited_at !== null
      || !Number.isFinite(statedAge) || statedAge < 18 || statedAge > 120) {
      return false;
    }
    if (detectExternalPromptInjection(locked.screening_answer ?? "")) return false;

    const contactHashes = [...new Set(
      [locked.luma_review_phone_hash, locked.contact_hash]
        .filter((h): h is string => typeof h === "string" && h.trim().length > 0),
    )];
    if (contactHashes.length === 0) return false;

    const localHour = localParts(now, timeZoneOf(locked.city || fallbackCity)).hour;
    const safeFollowupWindow = localHour >= 9 && localHour < 20;
    const guards = await evaluatePostEventContactGuards(tx, accountsFor(tx), appId, contactHashes, statedAge, now);

    const inviteUrl = `https://${domain}/join?ref=ext_event_${encodeURIComponent(locked.event_id)}`;
    const msg = buildPostEventExternalInviteMessage(
      {
        eventCompleted,
        networkFeedbackPositive: locked.network_vouched === true,
        safetyFlag: guards.safetyFlag,
        attendeeAge: guards.effectiveAge,
        optedOut: guards.optedOut,
        banned: guards.banned,
        alreadyMember: guards.alreadyMember,
        invitesSent: Number(locked.invite_attempts),
        safeFollowupWindow,
      },
      {
        attendeeFirstName: locked.first_name || "there",
        anchorFirstName: "Our host",
        eventTitle: locked.title,
        venueName: locked.venue_name ?? "the venue",
        inviteUrl,
      },
    );
    if (!msg.ok) return false;

    const guard = new LeakGuard({ forbidden: [], facts: [], canaries: [], contacts: true });
    if (guard.check(msg.text, { contactAllow: [inviteUrl] }).length > 0) return false;
    return await markExternalEventRsvpInvited(tx, locked.rsvp_id, now);
  }).catch(err => {
    log(`[external-events] post-event invite eligibility failed (${appId} ${c.eventId}:${c.rsvpId}): ${err instanceof Error ? err.message : String(err)}`);
    return false;
  });
}
