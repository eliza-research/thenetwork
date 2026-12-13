import { createHash, randomUUID } from "node:crypto";
import { isDevLoopbackAllowed, isLoopbackHostname, type MemberId } from "@thenetwork/core";
import { readCapped } from "../../platform/src/body.ts";
import { SVC_MIN_SECRET, svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import {
  CALENDAR_SCHEDULING_MAX_BODY, calendarOwnerProof, calendarOwnerRequest, calendarReplyObservation, parseCalendarSchedulingOwner,
  type CalendarOwnerRequest, type CalendarPreloadRequest, type CalendarSchedulingObservation, type CalendarSchedulingOwner,
} from "../../core/src/svc/calendar-scheduling.ts";
import {
  calendarAuthorityLifetimeMs, calendarCoverageMaxMs, calendarDirectTurnReadsBooked, calendarOwnerPath, calendarPreloadPath,
  calendarPreloadSeatAllowed, calendarReschedulePreloadAllowed, calendarSchedulingPurpose,
} from "../../core/src/generated/calendarFreeBusy.ts";
import { rescheduleDraftCurrent } from "../../core/src/generated/meetingReschedule.ts";
import { reviewApproved, storedCalendarOwnerOptedIn, type NetworkState } from "../src/network.ts";
import { parseNamedRescheduleRequest, rescheduleMemberRef, sameRescheduleRoster, type RescheduleCommand } from "../src/rescheduling.ts";

const REQ_TIMEOUT_MS = 1500;
const MAX_SVC_UNIX_S = 999_999_999_999;
const utf8Encoder = new TextEncoder();
const digest = (body: string) => createHash("sha256").update(body).digest("hex");
const validSvcEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && Math.floor(value / 1000) <= MAX_SVC_UNIX_S;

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

/** Limit reads to seats whose reviewed scheduling can advance in this unit. */
export function schedulingCalendarMembers(state: NetworkState, target: CalendarSchedulingTarget, now: number): MemberId[] {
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
    const probing = opp.stage === "probing" && opp.deadline > now;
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
  if (typeof key !== "string" || typeof now !== "function" || typeof send !== "function") {
    throw new Error("Calendar scheduling needs its own service key and an exact HTTPS Cloud origin");
  }
  let origin: URL | undefined;
  if (typeof rawOrigin === "string" && !rawOrigin.includes("?") && !rawOrigin.includes("#")) {
    try { origin = new URL(rawOrigin); } catch { origin = undefined; }
  }
  const loopback = origin ? isLoopbackHostname(origin.hostname) : false;
  const protocolOk = origin
    ? (loopback ? isDevLoopbackAllowed(env) && (origin.protocol === "http:" || origin.protocol === "https:") : origin.protocol === "https:")
    : false;
  if (!origin || !protocolOk || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/"
    || utf8Encoder.encode(key).length < SVC_MIN_SECRET || key === env.SERVICE_TURN_SECRET)
    throw new Error("Calendar scheduling needs its own service key and an exact HTTPS Cloud origin");
  const secret = key, cloud = origin.origin;

  return {
    async load(owner) {
      const parsedOwner = parseCalendarSchedulingOwner(owner);
      if (!parsedOwner) return;
      let floorNow = 0;
      let clockFailed = false;
      const advanceNow = (): number | undefined => {
        if (clockFailed) return undefined;
        const tick = now();
        if (!validSvcEpochMs(tick) || tick < floorNow) {
          clockFailed = true;
          return undefined;
        }
        floorNow = tick;
        return tick;
      };
      const started = advanceNow();
      if (started === undefined) return;
      const request: CalendarPreloadRequest = {
        app: parsedOwner.app,
        personId: parsedOwner.personId,
        memberId: parsedOwner.memberId,
        purpose: calendarSchedulingPurpose,
        nonce: randomUUID(),
        coverage: { start: started, end: started + calendarCoverageMaxMs },
      };
      const id = `calendar-read:${request.nonce}`, body = JSON.stringify(request);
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
          const bodyResult = await boundedBody(response);
          if (bodyResult.kind !== "ok" || !bodyResult.text || controller.signal.aborted) return;
          const raw = bodyResult.text;
          const checkedAt = advanceNow();
          if (checkedAt === undefined) return;
          const signed = await svcVerify(secret, { method: "POST", path: calendarPreloadPath, headers: response.headers, body: raw, nowS: Math.floor(checkedAt / 1000) });
          if (!signed.ok || signed.id !== `${id}:proof`) return;
          const parsedReply: unknown = JSON.parse(raw);
          const verifiedAt = advanceNow();
          if (verifiedAt === undefined) return;
          return calendarReplyObservation(parsedReply, request, digest(body), verifiedAt);
        })().catch(() => undefined);
        return await Promise.race([read, deadline]);
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },

    async ownerProof(req, resolve) {
      if (typeof resolve !== "function") return denied(503);
      let rawUrl: string;
      let method: string;
      let url: URL;
      try {
        if (!req || typeof req.url !== "string" || typeof req.method !== "string") return denied(400);
        rawUrl = req.url;
        method = req.method;
        url = new URL(rawUrl);
      } catch {
        return denied(400);
      }
      if (url.pathname !== calendarOwnerPath) return denied(404);
      if (url.search || url.hash || rawUrl.includes("?") || rawUrl.includes("#")) return denied(400);
      if (method !== "POST") return denied(405);
      try {
        const bodyResult = await boundedBody(req);
        if (bodyResult.kind === "too_large") return denied(413);
        if (bodyResult.kind !== "ok" || !bodyResult.text) return denied(400);
        const raw = bodyResult.text;
        const checkedAt = now();
        if (!validSvcEpochMs(checkedAt)) return denied(503);
        const auth = await svcVerify(secret, { method: "POST", path: calendarOwnerPath, headers: req.headers, body: raw, nowS: Math.floor(checkedAt / 1000) });
        if (!auth.ok) return auth.reason === "no_secret" ? denied(503) : denied(401);
        let parsedJson: unknown;
        try { parsedJson = JSON.parse(raw); } catch { return denied(400); }
        const input = calendarOwnerRequest(parsedJson);
        if (!input || auth.id !== `calendar-owner:${input.nonce}`) return denied(400);
        const resolvedOwner = await resolve(input);
        const owner = parseCalendarSchedulingOwner(resolvedOwner);
        if (!owner || owner.app !== input.app) return denied(403);
        const issued = now();
        if (!validSvcEpochMs(issued) || issued < checkedAt || issued - checkedAt >= calendarAuthorityLifetimeMs) return denied(503);
        const proof = calendarOwnerProof(owner, digest(raw), issued);
        if (!proof) return denied(503);
        const body = JSON.stringify(proof);
        const headers = await svcSign(secret, { method: "POST", path: calendarOwnerPath, id: `${auth.id}:proof`, body, nowS: Math.floor(issued / 1000) });
        const resolvedFresh = await resolve(input);
        const fresh = parseCalendarSchedulingOwner(resolvedFresh);
        const verifiedAt = now();
        if (!fresh || fresh.app !== owner.app || fresh.personId !== owner.personId || fresh.memberId !== owner.memberId
          || !validSvcEpochMs(verifiedAt) || verifiedAt < issued || verifiedAt >= proof.expiresAt) return denied(403);
        return new Response(body, { headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" } });
      } catch {
        return denied(503);
      }
    },
  };
}

async function boundedBody(source: Request | Response): Promise<{ kind: "ok"; text: string } | { kind: "too_large" } | { kind: "invalid_utf8" }> {
  const bytes = await readCapped(source, CALENDAR_SCHEDULING_MAX_BODY);
  if (bytes === "too_large") return { kind: "too_large" };
  try {
    return { kind: "ok", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { kind: "invalid_utf8" };
  }
}

function denied(status: number) {
  return Response.json({ error: "calendar_authority_unavailable" }, { status, headers: { "Cache-Control": "no-store" } });
}
