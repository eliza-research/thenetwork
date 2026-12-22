import { cloudJson, parseCloudJson } from "@thenetwork/core/svc/cloud";
import { createHash, randomUUID } from "node:crypto";
import { DAY, isDevLoopbackAllowed, isLoopbackHostname, isLoveDomain, type MemberId } from "@thenetwork/core";
import { DEFAULT_ATTENTION } from "@thenetwork/engine";
import { probeExpired, probeExpiryDeadline, probeResponseMs } from "@thenetwork/core/rules/probeDispatch";
import { readCapped } from "@thenetwork/core/body";
import { svcSign, svcVerify } from "@thenetwork/core/svc/svc-auth";
import {
  CALENDAR_SCHEDULING_MAX_BODY, calendarOwnerProof, calendarOwnerRequest, calendarReplyObservation, type CalendarOwnerRequest, type CalendarPreloadRequest,
  type CalendarSchedulingObservation, type CalendarSchedulingOwner,
} from "@thenetwork/core/svc/calendar-scheduling";
import {
  calendarAuthorityLifetimeMs, calendarCoverageMaxMs, calendarDirectTurnReadsBooked, calendarOwnerPath, calendarPreloadPath,
  calendarPreloadSeatAllowed, calendarReschedulePreloadAllowed, calendarSchedulingPurpose,
} from "@thenetwork/core/rules/calendarFreeBusy";
import { rescheduleDraftCurrent } from "@thenetwork/core/rules/meetingReschedule";
import { reviewApproved, storedCalendarOwnerOptedIn, type NetworkState } from "../src/network.ts";
import { parseNamedRescheduleRequest, rescheduleMemberRef, sameRescheduleRoster, type RescheduleCommand } from "../src/rescheduling.ts";

const REQ_TIMEOUT_MS = 1500;
const digest = (body: string) => createHash("sha256").update(body).digest("hex");

export type CalendarSchedulingTarget = { kind: "tick" } | {
  kind: "member"; memberId: MemberId; reschedule?: RescheduleCommand; namedReschedule?: { text: string; timeZone: string; receivedAt: number };
} | { kind: "review"; opportunityId: string };

function currentBookedSeat(opp: NetworkState["opps"][number], memberId: MemberId, now: number): boolean {
  return opp.stage === "scheduled" && (opp.meetingAt ?? 0) > now
    && opp.participants.includes(memberId) && calendarDirectTurnReadsBooked(new Map(opp.status).get(memberId) ?? "", false, true);
}

function rescheduleCalendarMembers(state: NetworkState, memberId: MemberId, command: RescheduleCommand, now: number): MemberId[] {
  if (command.kind === "format" || (command.kind === "vote" && !command.accepted)) return [];
  const matches = state.opps.filter(opp => {
    if (command.kind === "request") return opp.meetingAt === command.originalAt && currentBookedSeat(opp, memberId, now);
    const draft = opp.reschedule;
    return !!draft && draft.offered.includes(memberId) && rescheduleMemberRef(draft, memberId) === command.ref;
  });
  const [opp] = matches;
  if (!opp || !calendarReschedulePreloadAllowed(matches.length)) return [];
  const { meetingAt, reschedule: draft } = opp;
  if (opp.stage !== "scheduled" || meetingAt === undefined || meetingAt <= now || !reviewApproved(opp.review)
    || opp.seat || opp.publicEventRevision || opp.anchor?.type === "event" || opp.plan?.eventId) return [];
  const statuses = new Map(opp.status);
  const roster = [...new Set(opp.participants.filter(id => calendarPreloadSeatAllowed(statuses.get(id) ?? "", true, false)))].sort();
  if (!roster.includes(memberId) || roster.length < 2) return [];
  if (command.kind === "request") {
    if (command.proposedAt <= now || command.proposedAt === meetingAt) return [];
  } else if (!draft || draft.accepted.includes(memberId)
    || !rescheduleDraftCurrent(true, meetingAt === draft.originalAt, sameRescheduleRoster(draft.roster, roster),
      (opp.scheduleRevision ?? 0) === draft.revision, true, now, draft.expiresAt)) return [];
  return roster.filter(id => storedCalendarOwnerOptedIn(state, id, now));
}

const PROBE_WAIT = DEFAULT_ATTENTION.expiry.partnerProbeDays * DAY;

/** A sent probe stays open for its whole response window, which can end after the opportunity deadline. */
function probeWindowOpen(opp: NetworkState["opps"][number], app: string, now: number): boolean {
  const statuses = new Map(opp.status);
  return opp.participants.some(id => {
    const status = statuses.get(id) ?? "";
    if (status === "unavailable" || status === "no" || status === "dropped") return false;
    const sent = opp.sentAt?.[id];
    const deadline = probeExpiryDeadline(sent !== undefined,
      (sent ?? 0) + probeResponseMs(isLoveDomain(app), !!opp.timeRetry?.includes(id)),
      (opp.turnAt?.[id] ?? opp.createdAt) + PROBE_WAIT);
    return !probeExpired(now, deadline);
  });
}

/** Limit reads to seats whose reviewed scheduling can advance in this unit. */
export function schedulingCalendarMembers(state: NetworkState, target: CalendarSchedulingTarget, now: number, app: string): MemberId[] {
  if (target.kind === "member") {
    const { memberId, reschedule, namedReschedule } = target;
    if (reschedule) return rescheduleCalendarMembers(state, memberId, reschedule, now);
    if (namedReschedule) {
      const awaiting = state.members.find(member => member.id === memberId)?.awaiting?.kind;
      if (awaiting !== "probe" && awaiting !== "feedback" && awaiting !== "interview") {
        const bookings = state.opps.filter(opp => currentBookedSeat(opp, memberId, now));
        const named = parseNamedRescheduleRequest(namedReschedule.text, {
          now, receivedAt: namedReschedule.receivedAt, tz: namedReschedule.timeZone, bookings,
        });
        if (named) return rescheduleCalendarMembers(state, memberId, named, now);
      }
    }
  }
  const ids = new Set<MemberId>();
  for (const opp of state.opps) {
    const related = target.kind === "member" ? opp.participants.includes(target.memberId)
      : target.kind === "review" ? opp.id === target.opportunityId : true;
    if (!related || opp.seat) continue;
    const reviewing = opp.stage === "review" && target.kind === "review" && (opp.review?.deadline ?? 0) > now;
    const probing = opp.stage === "probing" && (opp.deadline > now || probeWindowOpen(opp, app, now));
    const statuses = new Map(opp.status);
    const pendingSeat = (id: MemberId) => calendarDirectTurnReadsBooked(statuses.get(id) ?? "", opp.planRun?.answers[id] === "pending", false);
    const lateJoin = target.kind === "tick" ? opp.participants.some(pendingSeat) : target.kind === "member" && pendingSeat(target.memberId);
    const booked = opp.stage === "scheduled" && (opp.meetingAt ?? 0) > now && lateJoin;
    if (!reviewing && !(reviewApproved(opp.review) && (probing || booked))) continue;
    // spec/calendarFreeBusy.md, "A scheduling read uses only the seats still involved in that work"
    const seats = opp.participants.filter(id => calendarPreloadSeatAllowed(statuses.get(id) ?? "", booked, lateJoin && pendingSeat(id)));
    if (target.kind === "member" && !seats.includes(target.memberId)) continue;
    for (const id of seats) {
      if (storedCalendarOwnerOptedIn(state, id, now)) ids.add(id);
    }
  }
  return [...ids].sort();
}

export interface CalendarSchedulingBridge {
  load(owner: CalendarSchedulingOwner): Promise<CalendarSchedulingObservation | undefined>;
  ownerProof(req: Request, resolve: (input: CalendarOwnerRequest) => Promise<CalendarSchedulingOwner | undefined>): Promise<Response>;
}

export function calendarSchedulingBridgeFromEnv(env: Record<string, string | undefined>, now: () => number, send: typeof fetch = fetch): CalendarSchedulingBridge | undefined {
  const key = env.NETWORK_CALENDAR_FREE_BUSY_SECRET, rawOrigin = env.NETWORK_CLOUD_DELIVERY_ORIGIN;
  if (!key) return;
  const origin = rawOrigin ? new URL(rawOrigin) : undefined;
  const loopback = origin ? isLoopbackHostname(origin.hostname) : false;
  const protocolOk = origin
    ? (loopback ? isDevLoopbackAllowed(env) && (origin.protocol === "http:" || origin.protocol === "https:") : origin.protocol === "https:")
    : false;
  if (!origin || !protocolOk || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/"
    || key.length < 32 || key === env.SERVICE_TURN_SECRET) throw new Error("Calendar scheduling needs its own service key and an exact HTTPS Cloud origin");
  const secret = key, cloud = origin.origin;

  return {
    async load(owner) {
      const started = now();
      if (!Number.isSafeInteger(started) || started < 0) return;
      const request: CalendarPreloadRequest = { ...owner, purpose: calendarSchedulingPurpose, nonce: randomUUID(), coverage: { start: started, end: started + calendarCoverageMaxMs } };
      const id = `calendar-read:${request.nonce}`, body = cloudJson(request);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<undefined>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(undefined); }, REQ_TIMEOUT_MS);
      });
      try {
        const read = (async () => {
          const auth = await svcSign(secret, { method: "POST", path: calendarPreloadPath, id, body, nowS: Math.floor(started / 1000) });
          const response = await send(cloud + calendarPreloadPath, { method: "POST", headers: { "Content-Type": "application/json", ...auth },
            cache: "no-store", redirect: "error", signal: controller.signal, body });
          if (response.status !== 200 || response.redirected || controller.signal.aborted) return;
          const raw = await boundedBody(response);
          if (!raw || controller.signal.aborted) return;
          const checkedAt = now();
          if (!Number.isSafeInteger(checkedAt) || checkedAt < started) return;
          const signed = await svcVerify(secret, { method: "POST", path: calendarPreloadPath, headers: response.headers, body: raw, nowS: Math.floor(checkedAt / 1000) });
          if (!signed.ok || signed.id !== `${id}:proof`) return;
          return calendarReplyObservation(parseCloudJson(raw), request, digest(body), now());
        })().catch(() => undefined);
        return await Promise.race([read, deadline]);
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },

    async ownerProof(req, resolve) {
      if (req.method !== "POST") return denied(405);
      if (new URL(req.url).search) return denied(400);
      try {
        const raw = await boundedBody(req);
        if (!raw) return denied(400);
        const checkedAt = now();
        if (!Number.isSafeInteger(checkedAt) || checkedAt < 0) return denied(503);
        const auth = await svcVerify(secret, { method: "POST", path: calendarOwnerPath, headers: req.headers, body: raw, nowS: Math.floor(checkedAt / 1000) });
        if (!auth.ok) return denied(401);
        let input: CalendarOwnerRequest | undefined;
        try { input = calendarOwnerRequest(parseCloudJson(raw)); } catch { return denied(400); }
        if (!input || auth.id !== `calendar-owner:${input.nonce}`) return denied(400);
        const owner = await resolve(input);
        if (!owner || owner.app !== input.app) return denied(403);
        const issued = now();
        if (!Number.isSafeInteger(issued) || issued < checkedAt || issued - checkedAt >= calendarAuthorityLifetimeMs) return denied(503);
        const proof = calendarOwnerProof(owner, digest(raw), issued);
        const body = cloudJson(proof);
        const headers = await svcSign(secret, { method: "POST", path: calendarOwnerPath, id: `${auth.id}:proof`, body, nowS: Math.floor(issued / 1000) });
        const fresh = await resolve(input);
        const verifiedAt = now();
        if (!fresh || fresh.app !== owner.app || fresh.personId !== owner.personId || fresh.memberId !== owner.memberId
          || !Number.isSafeInteger(verifiedAt) || verifiedAt < issued || verifiedAt >= proof.expiresAt) return denied(403);
        return new Response(body, { headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" } });
      } catch {
        return denied(503);
      }
    },
  };
}

async function boundedBody(source: Request | Response) {
  const bytes = await readCapped(source, CALENDAR_SCHEDULING_MAX_BODY);
  return bytes === "too_large" ? undefined : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function denied(status: number) {
  return Response.json({ error: "calendar_authority_unavailable" }, { status, headers: { "Cache-Control": "no-store" } });
}
