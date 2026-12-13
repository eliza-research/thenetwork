import {
  buildDatingOpenerScript, canBeMatched, canReconsiderExternalProspect, consentStateToCoreCode,
  DAY, effectivePersonaOutboundCap, evaluateContactExternalProspect, getCity, HOUR, isMinor, LeakGuard, type Clock, type ExternalProspectConsentState,
  personaStatusToCoreCode, type PersonaHealthStatus, type MemberId,
} from "@thenetwork/core";
import { DEFAULT_SLA_HOURS } from "../../../apps/observatory/src/apps.ts";
import { canStaffDecide, contactApproved, flaggedPairRetentionMs, initial, recordJudgment, staffDecide } from "../../core/src/generated/automatedReview.ts";
import { reviewLate } from "../../core/src/generated/reviewDeadline.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { sha256, stableStringify } from "../../engine/src/hash.ts";
import { packetSuspect, VERDICT_OF_NAME, type ReviewPacket } from "../../engine/src/reviewJudge.ts";
import type { JudgeWork } from "../src/network.ts";
import {
  eventForReview, getSourcingTicket, prospectConsentCutoff, upsertSourcingTicket, withProspectWriteScope,
  type StoredExternalEvent, type StoredExternalSourcingTicket, type UpsertSourcingTicketInput,
} from "./meetup-store.ts";
import type { ReviewJudgeWorker } from "./review-judge.ts";
import type { NetworkRuntime } from "./runtime.ts";

interface Proposal {
  previous: StoredExternalSourcingTicket;
  update: UpsertSourcingTicketInput;
  text?: string;
  staffId?: string;
  heldPacket?: string;
}

interface Member {
  age: number;
  tags: string[];
  status: PersonaHealthStatus;
  cap: number;
  used: number;
}

interface Prospect {
  stated_age: number;
  consent_state: ExternalProspectConsentState;
  created_at: Date;
  updated_at: Date;
  recontact_count: number;
  last_attempt: Date | null;
  other_open: boolean;
}

export function explicitScoutConsent(tags: ReadonlySet<string>): boolean {
  return !tags.has("external_scout_opt_out")
    && (tags.has("external_scout_opt_in") || tags.has("external_sourcing_opt_in"));
}

function requiresJudgment(stage: UpsertSourcingTicketInput["state"]): boolean {
  return stage === "scouting" || stage === "prospect_qualifying" || stage === "member_probed" || stage === "warm_invite";
}

async function packetFor(
  tx: SQL, rt: NetworkRuntime, { previous, update, text }: Proposal, now: number,
): Promise<{ work: JudgeWork; member: Member; prospect?: Prospect; script?: string } | undefined> {
  const app = rt.app.id;
  const stage = update.state;
  const memberId = previous.memberId as MemberId;
  const deadline = previous.updatedAt + DEFAULT_SLA_HOURS[app] * HOUR;
  if (app !== "slop" || (requiresJudgment(stage) && reviewLate(now, deadline))) return;
  const [member] = await tx<Member[]>`
    select a.age, p.status, p.daily_outbound_cap as cap,
      case when p.daily_outbound_day < timezone(p.tz, ${new Date(now)}::timestamptz)::date then 0
        else p.daily_outbound_count end as used,
      array(select unnest(f.tags) from network.facets f
      where f.app_id = m.app_id and f.member_id = m.id and f.status = 'confirmed'
        and f.valid_from <= ${new Date(now)} and (f.valid_to is null or f.valid_to > ${new Date(now)})
        and f.provenance = 'said' and f.source in ('member','chat')) as tags
    from network.members m
    join platform.matching_ages a on a.member_id = m.id and a.app_id = m.app_id
    join platform.matchmaker_personas p on p.id = ${previous.assignedPersonaId} and p.city = m.home_city
    where m.app_id = ${app} and m.id = ${memberId} and m.home_city = ${previous.city}
      and m.account_status = 'active' and not m.opted_out
      and a.minor_signal_at is null and not coalesce(a.banned or a.staff_held or a.report_held, false)
      and p.human_operated and p.status in ('active', 'degraded') and btrim(p.bio_disclosure) <> ''
    for update of m, p
  `;
  if (!member || !canBeMatched(member.age) || isMinor(member.age)
    || !explicitScoutConsent(new Set(member.tags.map(t => t.toLowerCase())))) return;
  if (stage === "prospect_qualifying" && member.used >= effectivePersonaOutboundCap(personaStatusToCoreCode(member.status), member.cap)) return;
  let prospect: Prospect | undefined;
  if (stage !== "scouting") {
    [prospect] = await tx<Prospect[]>`
      select stated_age, consent_state, created_at, updated_at, recontact_count,
        (select max(t.updated_at) from platform.external_sourcing_tickets t
          where t.prospect_id = platform.external_prospects.id and t.id <> ${previous.id}) as last_attempt,
        exists(select 1 from platform.external_sourcing_tickets t where t.prospect_id = platform.external_prospects.id
          and t.id <> ${previous.id} and t.state <> 'closed') as other_open
      from platform.external_prospects
      where id = ${update.prospectId ?? null} and dedupe_hash = ${update.prospectDedupeHash ?? null}
        and city = ${previous.city} and assigned_persona_id = ${previous.assignedPersonaId}
        and not held and not red_flagged and converted_member_id is null
        and consent_state not in ('declined','stopped','banned')
        and expires_at > ${new Date(now)} and created_at > ${prospectConsentCutoff(tx, now)}
        and (phone_hash is null or not platform.is_suppressed_phone_hash(phone_hash))
        and not exists (select 1 from platform.external_prospect_suppressions s
          where s.dedupe_hash = platform.external_prospects.dedupe_hash and (s.permanent or s.suppress_until > ${new Date(now)}))
      for update
    `;
    if (!prospect || !canBeMatched(prospect.stated_age) || isMinor(prospect.stated_age) || prospect.other_open || (stage !== "prospect_qualifying" && prospect.consent_state === "none")
      || (stage === "prospect_sms_optin" && prospect.consent_state !== "sms_logistics_optin")) return;
  }
  const script = stage === "prospect_qualifying"
    ? buildDatingOpenerScript({ prospectFirstName: "there", cityName: getCity(previous.city)?.name ?? previous.city })
    : text;
  if ((stage === "member_probed" && !script) || (script && (script.length > 320 || new LeakGuard({ contacts: true }).check(script).length))) return;
  const ages = prospect ? [member.age, prospect.stated_age] : [member.age];
  const packet: ReviewPacket = {
    app, networkId: rt.id, origin: "external_sourcing", kind: stage, category: "romance", lane: "dating",
    oppId: `sourcing:${sha256(previous.id)}:${stage}`, revision: 0, deadline,
    objective: `Human matchmaker in ${previous.city}. The member opted into outside scouting. Step: ${stage}.`,
    components: null, score: 0, exploration: false, rubric: "adult",
    ageFacts: { rosterHasMinor: false, youngest: Math.min(...ages), oldest: Math.max(...ages), codeChecks: [] },
    roster: ages.map((age, index) => ({
      ref: index ? "P2" : "P1", firstName: "", age, minor: false, role: index ? "participant" : "requester",
      told: index ? "External adult prospect" : "Member seeking an introduction",
    })),
    probes: script ? [{ ref: stage === "member_probed" ? "P1" : "P2", text: script, reveal: { text: "" } }] : [],
    plan: null, replacements: [], packetHash: "",
    basePacketHash: sha256(stableStringify({ previous, stage, prospectId: update.prospectId, prospect, gate: update.warmInviteGate, script })),
  };
  const flagged = requiresJudgment(stage) && await tx`
    select 1 from network.review_judgments
    where app_id = ${app} and network_id = ${rt.id} and opportunity_id = ${packet.oppId}
      and status = 'decided' and verdict = 'flag' and decided_at >= ${new Date(now - flaggedPairRetentionMs)}
    limit 1
  `;
  return { work: { packet, packetClean: !packetSuspect(packet, []), members: { P1: memberId }, priorFlag: !!flagged && flagged.length > 0 },
    member, prospect, script };
}

type TransitionResult =
  | { ok: true; id: string; script?: string; reviewItemId?: string }
  | { ok: false; reason: string; heldPacket?: string };

export async function reviewedSourcingStep(
  rt: NetworkRuntime, worker: ReviewJudgeWorker, clock: Clock, signal: AbortSignal, input: Proposal,
): Promise<TransitionResult> {
  const { previous, update, staffId, heldPacket } = input;
  const stage = update.state;
  const refused = { ok: false, reason: "sourcing_not_eligible" } as const;
  const needsReview = requiresJudgment(stage);
  if (needsReview && reviewLate(clock.now(), previous.updatedAt + DEFAULT_SLA_HOURS[rt.app.id] * HOUR)) {
    await rt.scoped(tx => tx`update platform.external_sourcing_tickets set state = 'closed',
      closed_reason = 'review_expired', updated_at = ${new Date(clock.now())}
      where id = ${previous.id} and app_id = ${rt.app.id} and state = ${previous.state}
        and updated_at = ${new Date(previous.updatedAt)}`);
    return { ok: false, reason: "review_expired" };
  }
  if (needsReview && !staffId) return { ok: false, reason: "named_reviewer_required" };
  const ready = () => rt.readState(n => n.sourcingMemberReady(previous.memberId as MemberId));
  if (!await ready()) return refused;
  const proposed = await rt.scoped(tx => packetFor(tx, rt, input, clock.now()));
  if (!proposed) return refused;
  const judged = needsReview ? await worker.externalDecision(rt, proposed.work, signal) : undefined;
  if (needsReview && !judged) return { ok: false, reason: "review_pending" };
  if (judged && !await ready()) return refused;
  return rt.scoped(tx => withProspectWriteScope(tx, async locked => {
    const current = await getSourcingTicket(locked, rt.app.id, previous.id, true);
    if (!current || stableStringify(current) !== stableStringify(previous)) return refused;
    const checked = await packetFor(locked, rt, input, clock.now());
    if (!checked || checked.work.packet.basePacketHash !== proposed.work.packet.basePacketHash) return refused;
    const now = clock.now();
    if (judged) {
      if (judged.basePacketHash !== checked.work.packet.basePacketHash || judged.reviewer !== rt.net.judgeReviewer) return refused;
      const late = reviewLate(now, checked.work.packet.deadline);
      let review = recordJudgment(initial, judged.revision, VERDICT_OF_NAME[judged.verdict], true, true, late);
      if (review.phase === "HeldForStaff") {
        if (!staffId || heldPacket !== judged.packetHash || !canStaffDecide(review, judged.revision, true)) {
          return { ok: false, reason: "review_held", heldPacket: judged.packetHash };
        }
        review = staffDecide(review, judged.revision, true, true, late);
      }
      if (!contactApproved(review)) return refused;
      if (stage === "prospect_qualifying") {
        const { prospect, script, member } = checked;
        if (!prospect || !script || !evaluateContactExternalProspect({
          draftText: script, statedAge: prospect.stated_age, reviewApproved: contactApproved(review),
          personaDisclosed: true, passedLeakAndClefGuard: checked.work.packetClean, optedOut: false,
          declined: false, suppressed: false, isSmsHandoff: false, hasLoggedOffAppConsent: false,
          personaStatus: personaStatusToCoreCode(member.status), dailyOutboundCount: member.used, dailyOutboundCap: member.cap,
          evasionAttempt: false, memberHeld: false, prospectHeld: false, memberBanned: false, prospectBanned: false,
          personaMatchesLock: true, consentState: consentStateToCoreCode(prospect.consent_state),
          cacheAgeDays: Math.floor((now - prospect.created_at.getTime()) / DAY),
        })) return refused;
      }
      if (stage === "prospect_qualifying" && checked.prospect?.last_attempt) {
        const prospect = checked.prospect;
        if (!canReconsiderExternalProspect({
          consentState: consentStateToCoreCode(prospect.consent_state),
          cacheAgeDays: Math.floor((now - prospect.created_at.getTime()) / DAY),
          daysSinceLastContact: Math.floor((now - checked.prospect.last_attempt.getTime()) / DAY),
          recontactCount: prospect.recontact_count, statedAge: prospect.stated_age,
          optedOut: false, banned: false, redFlagged: false, personaMatchesLock: true, reviewApproved: contactApproved(review),
        })) return refused;
      }
    }
    const saved = await upsertSourcingTicket(locked, rt.app.id, { ...update, reviewItemId: judged?.packetHash, nowMs: now });
    if (!saved.ok) return saved;
    if (stage === "prospect_qualifying") {
      await locked`update platform.matchmaker_personas set daily_outbound_count = ${checked.member.used + 1},
        daily_outbound_day = timezone(tz, ${new Date(now)}::timestamptz)::date
        where id = ${previous.assignedPersonaId}`;
      if (checked.prospect?.last_attempt) await locked`update platform.external_prospects
        set recontact_count = recontact_count + 1, updated_at = ${new Date(now)} where id = ${update.prospectId ?? null}`;
    }
    if (judged && staffId) {
      await locked`insert into network.staff_audit (at, actor, action, target_type, target_id, mode, ok, detail, app_id)
        values (${new Date(now)}, ${staffId}, ${judged.verdict === "approve" ? "authorize_sourcing" : "approve_held_sourcing"}, 'case', ${previous.id}, 'real', true,
          ${{ packetHash: judged.packetHash, stage }}::jsonb, ${rt.app.id})`;
    }
    return { ...saved, reviewItemId: judged?.packetHash, script: checked.script };
  }));
}

type ExternalReview =
  | { ok: true; receipt?: { event: StoredExternalEvent; packetHash: string; held: boolean; reviewedAt: number } }
  | { ok: false; reason: string; heldPacket?: string; event?: StoredExternalEvent };

export async function reviewEventDraft(
  rt: NetworkRuntime, worker: ReviewJudgeWorker, clock: Clock, signal: AbortSignal, id: string, heldPacket: unknown,
): Promise<ExternalReview> {
  const app = rt.app.id;
  const draft = await rt.scoped(tx => eventForReview(tx, app, id));
  if (!draft) return { ok: false, reason: "not_found" };
  if (draft.status === "published" || draft.status === "active") return { ok: true };
  if (draft.status !== "pending_review" && draft.status !== "draft") return { ok: false, reason: "event_not_open" };
  const denied = { ok: false, reason: "publish_gate_rejected", event: draft } as const;
  if (!draft.anchorMemberId || draft.confirmedNetworkAnchors < 1 || !draft.externalCrowdDisclosed
    || !draft.approvalRequired || !draft.hideGuestList || !draft.isPublic) return denied;
  const [anchor] = await rt.scoped(tx => tx<{ age: number }[]>`
    select a.age from platform.matching_ages a join network.members m on m.app_id=a.app_id and m.id=a.member_id
      where a.app_id=${app} and a.member_id=${draft.anchorMemberId} and a.minor_signal_at is null
        and not a.banned and not a.staff_held and not a.report_held and m.account_status='active' and not m.opted_out`);
  const deadline = Math.min(draft.startAt, draft.createdAt + DEFAULT_SLA_HOURS[app] * HOUR);
  if (!anchor || !canBeMatched(anchor.age) || isMinor(anchor.age) || reviewLate(clock.now(), deadline)) return denied;
  const text = [draft.title, draft.description].join("\n").trim();
  if (new LeakGuard({ contacts: true }).check(text).length) return denied;
  const packet: ReviewPacket = {
    app, networkId: rt.id, origin: "external_event", kind: "event", category: "social", lane: null,
    oppId: `event:${sha256(id)}`, revision: 0, deadline,
    objective: `Adult public ${draft.platform} meetup in ${draft.city}. Hidden guest list, host approval and disclosed external guests.`,
    components: null, score: 0, exploration: false, rubric: "adult",
    ageFacts: { rosterHasMinor: false, youngest: anchor.age, oldest: anchor.age, codeChecks: [] },
    roster: [{ ref: "P1", firstName: "", role: "host", age: anchor.age, minor: false, told: "Confirmed adult host" }],
    probes: [{ ref: "P1", text, reveal: { text: "" } }], plan: null, replacements: [], packetHash: "",
    basePacketHash: sha256(stableStringify({ draft: { ...draft, reviewApproved: undefined, updatedAt: undefined,
      reviewItemId: undefined }, anchor })),
  };
  const [flag] = await rt.scoped(tx => tx`select 1 from network.review_judgments
    where app_id=${app} and network_id=${rt.id} and opportunity_id=${packet.oppId}
      and verdict='flag' and decided_at >= ${new Date(clock.now() - flaggedPairRetentionMs)} limit 1`);
  const decision = await worker.externalDecision(rt, {
    packet, packetClean: !packetSuspect(packet, []), members: { P1: draft.anchorMemberId as MemberId }, priorFlag: !!flag,
  }, signal);
  if (!decision || decision.basePacketHash !== packet.basePacketHash || decision.reviewer !== rt.net.judgeReviewer) {
    return { ok: false, reason: "review_pending" };
  }
  const late = reviewLate(clock.now(), deadline);
  let review = recordJudgment(initial, decision.revision, VERDICT_OF_NAME[decision.verdict], true, true, late);
  if (review.phase === "HeldForStaff") {
    if (heldPacket !== decision.packetHash || !canStaffDecide(review, decision.revision, true)) {
      return { ok: false, reason: "review_held", heldPacket: decision.packetHash };
    }
    review = staffDecide(review, decision.revision, true, true, late);
  }
  if (!contactApproved(review)) return denied;
  return { ok: true, receipt: { event: draft, packetHash: decision.packetHash, held: decision.verdict !== "approve", reviewedAt: clock.now() } };
}
