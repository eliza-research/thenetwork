import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ALL_SEED_VENUES, DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem, simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { seedCity } from "../../../scripts/city-seed.ts";
import { NetworkService, WORK_EMAIL_WEBHOOK_PATH } from "../service/service.ts";
import { calendarReplyCurrent, issueCalendarInvite, requestedCalendarFile } from "../service/calendar-invite.ts";
import { BlooioAdapter, originalBookingNoticeStale } from "../service/channel.ts";
import { localBookingStart, rescheduleUpdateKey, type RescheduleDraft } from "../src/rescheduling.ts";
import type { VideoMeetingUpdateRequest } from "../src/network.ts";
import { parseWorkEmailWebhookEvent, videoMeetingTransportFromEnv, workEmailTransportFromEnv } from "../service/work-comms.ts";
import { memberReliabilityMultiplier, recordReliabilityChange } from "../src/member-reliability.ts";
import { approveWorkFixture } from "./work-intro-fixture.ts";
import { Mini } from "./mini.ts";

const T = 60_000;
const WED_14_NYC = Date.UTC(2026, 9, 14, 18, 0, 0);
const TURN_SECRET = "coordination-upgrades-turn-secret-0123456789";

async function signTurn(req: TurnRequest): Promise<{ body: string; headers: Record<string, string> }> {
  const body = JSON.stringify(req);
  const sig = await svcSign(TURN_SECRET, {
    method: "POST",
    path: TURN_PATH,
    id: req.messageId,
    body,
    nowS: Math.floor(req.receivedAt / 1000),
  });
  return {
    body,
    headers: {
      "content-type": "application/json",
      ...sig,
    },
  };
}

describe("Coordination P0/P1/P2 pure network regressions", () => {
  test("bookedNear excludes WarmEmail work intros and timeOptionsFor filters already-booked slots", async () => {
    const w = new Mini([], { city: "nyc" });
    for (const [id, name, area] of [
      ["a", "Ava Chen", "East Village"],
      ["b", "Ben Ortiz", "East Village"],
      ["c", "Cara Patel", "East Village"],
    ] as const) {
      w.members.push({
        id,
        name,
        homeCity: "nyc",
        state: "normal",
        joinedAt: w.clock.now(),
        age: 29,
        unansweredProactive: 0,
        prefs: {
          categoriesOptIn: ["social", "hobby", "professional"],
          quietHours: [23, 7],
          romanceOptIn: false,
          formats: ["one_to_one"],
          maxTravelMinutes: 45,
          onlyWhenAsked: false,
        },
      });
      w.presence.push({ memberId: id, city: "nyc", type: "home", areas: [area] });
    }
    await w.onboard("a", "b", "c");

    const opp1 = w.propose(["a", "b"], { category: "social", objective: "Coffee chat" });
    await w.runUntil(() => w.net.opps.has(opp1), 2 * DAY);
    await w.answerProbes(["a", "b"]);
    const booked1 = w.net.opps.get(opp1)!;
    expect(booked1.stage).toBe("scheduled");
    const firstSlot = booked1.meetingAt!;

    const fakeOpp2 = {
      ...booked1,
      id: "opp-second-check",
      participants: ["a", "c"],
      status: new Map([["a", "probing"], ["c", "queued"]]),
      meetingAt: undefined,
      offered: undefined,
      picks: undefined,
    };
    const offeredA = (w.net as unknown as {
      timeOptionsFor(o: typeof fakeOpp2, id: string, now: number): Array<{ start: number; end: number }>;
    }).timeOptionsFor(fakeOpp2, "a", w.clock.now());
    expect(offeredA.length).toBeGreaterThan(0);
    for (const opt of offeredA) {
      expect(Math.abs(opt.start - firstSlot)).toBeGreaterThanOrEqual(4 * HOUR);
    }

    const fakeWork = {
      ...booked1,
      id: "opp-warm-email-non-blocking",
      participants: ["a", "c"],
      stage: "scheduled" as const,
      status: new Map([["a", "yes" as const], ["c", "yes" as const]]),
      meetingAt: w.clock.now() + 24 * HOUR,
      workIntro: {
        introId: "opp-warm-email-non-blocking",
        app: "ntwrk" as const,
        candidateId: "a",
        managerId: "c",
        candidateOptIn: true,
        managerOptIn: true,
        channel: "WarmEmail" as const,
        emailSentAt: w.clock.now(),
        followupDueAt: w.clock.now() + 24 * HOUR,
      },
    };
    w.net.opps.set(fakeWork.id, fakeWork);
    expect((w.net as unknown as { bookedNear(id: string, t: number): boolean }).bookedNear("a", fakeWork.meetingAt)).toBe(false);
  });

  test("venue swap preserves meetup state, increments scheduleRevision, sets peer.awaiting, and invokes onVenueRejection", async () => {
    const rejections: Array<{ venueId: string; memberId: string; reason: string; rejectedAt: number }> = [];
    const w = new Mini([], {
      city: "sf",
      engine: { cities: ["sf"] },
      arrivalBriefs: true,
      onVenueRejection: r => { rejections.push(r); },
    });
    for (const [id, name, area] of [["s1", "Ana Diaz", "Mission"], ["s2", "Ben Ito", "Hayes Valley"]] as const) {
      w.members.push({
        id,
        name,
        homeCity: "sf",
        state: "normal",
        joinedAt: w.clock.now(),
        age: 30,
        unansweredProactive: 0,
        prefs: {
          categoriesOptIn: ["social", "hobby"],
          quietHours: [23, 7],
          romanceOptIn: false,
          formats: ["one_to_one"],
          maxTravelMinutes: 45,
          onlyWhenAsked: false,
        },
      });
      w.presence.push({ memberId: id, city: "sf", type: "home", areas: [area] });
    }
    await w.onboard("s1", "s2");
    const oppId = w.propose(["s1", "s2"], { category: "social", objective: "Coffee hangout" });
    await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
    await w.answerProbes(["s1", "s2"]);
    const opp = w.net.opps.get(oppId)!;
    expect(opp.stage).toBe("scheduled");
    const revBefore = opp.scheduleRevision ?? 0;
    const oldVenueId = opp.venueId;
    const meetupBefore = w.net.meetups.getMeetup(oppId)!;
    meetupBefore.preBriefSent = true;
    meetupBefore.checkedInIds.push("s2");

    await w.say("s1", "Can we pick a different spot? That place is too loud.");
    const oppAfter = w.net.opps.get(oppId)!;
    expect(oppAfter.venueId).not.toBe(oldVenueId);
    expect(oppAfter.scheduleRevision).toBe(revBefore + 1);
    const meetupAfter = w.net.meetups.getMeetup(oppId)!;
    expect(meetupAfter.preBriefSent).toBe(true);
    expect(meetupAfter.checkedInIds).toContain("s2");
    const s2AfterSwap = w.net.exportState().members.find(m => m.id === "s2");
    expect(s2AfterSwap?.awaiting?.kind).toBe("booked");
    expect(s2AfterSwap?.awaiting?.oppId).toBe(oppId);
    expect(rejections).toHaveLength(1);
    expect(rejections[0]?.venueId).toBe(oldVenueId);
  });

  test("finalize reverses false provisional no-show strikes when attendance is confirmed", async () => {
    const reliabilityEvents: Array<{ memberId: string; kind: string }> = [];
    const w = new Mini([], {
      city: "sf",
      engine: { cities: ["sf"] },
      arrivalBriefs: true,
      onReliabilityChange: c => {
        reliabilityEvents.push({ memberId: c.memberId, kind: c.kind });
        return true;
      },
    });
    for (const [id, name, area] of [["s1", "Ana Diaz", "Mission"], ["s2", "Ben Ito", "Hayes Valley"]] as const) {
      w.members.push({
        id,
        name,
        homeCity: "sf",
        state: "normal",
        joinedAt: w.clock.now(),
        age: 30,
        unansweredProactive: 0,
        prefs: {
          categoriesOptIn: ["social", "hobby"],
          quietHours: [23, 7],
          romanceOptIn: false,
          formats: ["one_to_one"],
          maxTravelMinutes: 45,
          onlyWhenAsked: false,
        },
      });
      w.presence.push({ memberId: id, city: "sf", type: "home", areas: [area] });
    }
    await w.onboard("s1", "s2");
    const oppId = w.propose(["s1", "s2"], { category: "social", objective: "Coffee hangout" });
    await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
    await w.answerProbes(["s1", "s2"]);
    const opp = w.net.opps.get(oppId)!;

    w.clock.set(opp.meetingAt! + 5 * MINUTE);
    await w.say("s1", "I am here!");
    w.clock.set(opp.meetingAt! + 50 * MINUTE);
    await w.net.tick(w.clock.now());
    const s2AfterProvisional = w.net.exportState().members.find(m => m.id === "s2")!;
    expect(s2AfterProvisional.provisionalNoShow).toBe(true);
    expect(s2AfterProvisional.strikes).toBeGreaterThan(0);

    w.clock.set(opp.meetingAt! + 24 * HOUR);
    await w.net.tick(w.clock.now());
    await w.say("s1", "It was great meeting Ben!");
    await w.say("s2", "Had a great time meeting Ana!");
    w.clock.set(opp.meetingAt! + 5 * DAY);
    await w.net.tick(w.clock.now());

    const s2AfterFinalize = w.net.exportState().members.find(m => m.id === "s2")!;
    expect(s2AfterFinalize.provisionalNoShow).toBe(false);
    expect(s2AfterFinalize.strikes).toBe(0);
    expect(reliabilityEvents.some(e => e.memberId === "s2" && e.kind === "reverse_provisional_no_show")).toBe(true);
  });

  test("provisional_no_show -> confirmed_no_show preserves strike and multiplier parity without double penalty", () => {
    const clean = { noShows: 0, completedSinceLastNoShow: 0, strikes: 0, provisionalNoShow: false };
    const afterProvisional = recordReliabilityChange(clean, "provisional_no_show");
    expect(afterProvisional.provisionalNoShow).toBe(true);
    expect(afterProvisional.noShows).toBe(0);
    expect(afterProvisional.strikes).toBeGreaterThan(0);

    const afterConfirmed = recordReliabilityChange(afterProvisional, "confirmed_no_show");
    expect(afterConfirmed.provisionalNoShow).toBe(false);
    expect(afterConfirmed.noShows).toBe(1);
    expect(afterConfirmed.strikes).toBe(afterProvisional.strikes);
    expect(memberReliabilityMultiplier(afterConfirmed)).toBe(memberReliabilityMultiplier(afterProvisional));

    const directConfirmed = recordReliabilityChange(clean, "confirmed_no_show");
    expect(directConfirmed.provisionalNoShow).toBe(false);
    expect(directConfirmed.noShows).toBe(1);
    expect(directConfirmed.strikes).toBe(afterConfirmed.strikes);
    expect(memberReliabilityMultiplier(directConfirmed)).toBe(memberReliabilityMultiplier(afterConfirmed));
  });

  test("ScheduledVideo supports reschedule, calendarEventFor, and updating video URL", async () => {
    let createdCount = 0;
    let refused = false;
    const updates: VideoMeetingUpdateRequest[] = [];
    const w = new Mini([], {
      app: "peon",
      stageVideoMeetingUpdate: update => updates.push(update),
      city: "nyc",
      engine: { cities: ["nyc"] },
    });
    const origCtx = (w.net as unknown as { ctx: Record<string, unknown> }).ctx;
    origCtx.createVideoMeeting = (req: { oppId: string; startAt: number }) => {
      if (refused) return undefined;
      createdCount++;
      return { url: `https://meet.example.com/room-${req.oppId}-${createdCount}` };
    };
    for (const [id, name, area] of [["c1", "Chris Lin", "Midtown"], ["m1", "Maya Ross", "Midtown"]] as const) {
      w.members.push({
        id,
        name,
        homeCity: "nyc",
        state: "normal",
        joinedAt: w.clock.now(),
        age: 31,
        unansweredProactive: 0,
        prefs: {
          categoriesOptIn: ["professional"],
          quietHours: [23, 7],
          romanceOptIn: false,
          formats: ["one_to_one"],
          maxTravelMinutes: 45,
          onlyWhenAsked: false,
        },
      });
      w.presence.push({ memberId: id, city: "nyc", type: "home", areas: [area] });
    }
    await w.onboard("c1", "m1");
    const oppId = w.propose(["c1", "m1"], { category: "professional", objective: "Video intro for founding engineer" });
    await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
    await w.answerProbes(["c1", "m1"]);
    const opp = w.net.opps.get(oppId)!;
    expect(opp.stage).toBe("scheduled");
    expect(opp.workIntro?.channel).toBe("ScheduledVideo");
    expect(opp.workIntro?.videoUrl).toContain("https://meet.example.com/room-");
    const initialUrl = opp.workIntro!.videoUrl!;

    const calEvent = w.net.calendarEventFor(oppId, "c1");
    expect(calEvent).toBeDefined();
    expect(calEvent?.videoUrl).toBe(initialUrl);
    expect(calEvent?.startMs).toBe(opp.workIntro!.videoSlotAt);

    const nextSlot = opp.meetingAt! + 24 * HOUR;
    const viable = (w.net as unknown as {
      rescheduleSlotViable(o: typeof opp, roster: readonly string[], start: number, now: number): boolean;
    }).rescheduleSlotViable(opp, ["c1", "m1"], nextSlot, w.clock.now());
    expect(viable).toBe(true);

    const original = opp.meetingAt!;
    const move = async (proposedAt = nextSlot) => {
      await w.say("m1", "Got it.");
      const offset = w.sent.length;
      await w.say("c1", `RESCHEDULE ${localBookingStart(opp.meetingAt!)} TO ${localBookingStart(proposedAt)}`);
      for (const id of ["c1", "m1"]) {
        const offer = w.sent.slice(offset).find(item => item.to === id && item.body.includes("RESCHEDULE YES"));
        const vote = /RESCHEDULE YES [a-p]{16}/.exec(offer?.body ?? "")?.[0];
        expect(vote, JSON.stringify([w.sent.slice(offset), w.log("send_refused")])).toBeDefined();
        await w.say(id, vote!);
      }
    };

    const revisions = () => w.sent.filter(item => item.meta.bookingUpdate?.revision === 1);
    refused = true;
    await move();
    expect.soft(opp.meetingAt).toBe(original);
    expect.soft(revisions()).toHaveLength(0);
    expect.soft(w.net.calendarEventFor(oppId, "c1")?.videoUrl).toBe(initialUrl);
    refused = false;
    await move();
    expect(opp.meetingAt).toBe(nextSlot);
    expect(opp.workIntro?.videoSlotAt).toBe(nextSlot);
    expect(opp.workIntro?.videoUrl).not.toBe(initialUrl);
    expect(opp.scheduleRevision).toBe(1);
    expect(revisions().map(item => item.to).sort()).toEqual(["c1", "m1"]);
    for (const item of revisions()) {
      expect(item.body).toContain(opp.workIntro!.videoUrl!);
      expect(item.body).not.toContain(initialUrl);
      expect(w.net.calendarEventFor(oppId, item.to)?.videoUrl).toBe(opp.workIntro!.videoUrl!);
    }
    expect(w.net.calendarEventFor(oppId, "other")).toBeUndefined();
    expect(w.meetings.filter(item => item.previousAt === original)).toHaveLength(1);

    const followup = opp.workIntro!.followupDueAt;
    const replay = () => w.net.rescheduleReplyCurrent("m1", rescheduleUpdateKey(oppId, 1, "m1"));
    expect(replay()).toBe(true);
    origCtx.createVideoMeeting = undefined;
    await move(original);
    expect(updates).toHaveLength(1);
    expect.soft(replay()).toBe(false);
    w.clock.advance(DAY);
    await w.net.tick(w.clock.now());
    expect(opp.meetingAt).toBe(nextSlot);
    expect(opp.workIntro!.followupDueAt).toBe(followup);
    expect(opp.workIntroPendingUpdate).toBeUndefined();
    expect(opp.workIntro?.videoUrl).toBeUndefined();
    expect.soft(replay()).toBe(false);
    expect(w.net.calendarEventFor(oppId, "c1")).toBeUndefined();
    await move(original);
    expect(updates).toHaveLength(2);
    expect(w.net.completeWorkVideoUpdate(updates[0]!, { ok: true, url: "https://meet.example.com/stale" })).toBe(false);
    expect(w.net.completeWorkVideoUpdate(updates[1]!, { ok: true, url: "https://meet.example.com/new" })).toBe(true);
    expect(w.net.calendarEventFor(oppId, "c1")?.videoUrl).toBe("https://meet.example.com/new");
    expect(w.net.calendarEventFor(oppId, "m1")?.startMs).toBe(original);
    expect(opp.scheduleRevision).toBe(2);
    expect(replay()).toBe(false);
    expect(w.net.rescheduleReplyCurrent("m1", rescheduleUpdateKey(oppId, 2, "m1"))).toBe(true);
    expect(w.sent.some(item => item.body.includes("https://meet.example.com/stale"))).toBe(false);
  });

  test("work-comms transports fail closed outside dev for loopback, default video to Daily.co /rooms, omit duplicate cc, and parse bounce webhooks", async () => {
    const clock = new SimClock(WED_14_NYC);
    expect(workEmailTransportFromEnv({
      PLATFORM_ENV: "production",
      WORK_EMAIL_API_URL: "http://127.0.0.1:9999/work-email",
      WORK_EMAIL_API_KEY: "test-key",
    }, clock)).toBeUndefined();
    expect(videoMeetingTransportFromEnv({
      PLATFORM_ENV: "production",
      VIDEO_MEETING_API_URL: "http://127.0.0.1:9999/video",
      VIDEO_MEETING_API_KEY: "test-key",
    }, clock)).toBeUndefined();

    const dailyReqs: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const dailyTransport = videoMeetingTransportFromEnv(
      { PLATFORM_ENV: "production", VIDEO_MEETING_API_KEY: "daily-key" },
      clock,
      async (input, init) => {
        dailyReqs.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return Response.json({ name: "tn-opp-1", url: "https://thenetwork.daily.co/tn-opp-1" });
      },
    );
    expect(dailyTransport).toBeDefined();
    const createdRoom = await dailyTransport!.create({
      oppId: "opp-daily-1",
      app: "peon",
      candidateId: "m1" as never,
      managerId: "m2" as never,
      startAt: WED_14_NYC + HOUR,
      title: "Staff Eng Intro",
    });
    expect(createdRoom).toEqual({ ok: true, id: "tn-opp-1", url: "https://thenetwork.daily.co/tn-opp-1" });
    expect(dailyReqs[0]?.url).toBe("https://api.daily.co/v1/rooms");
    expect(dailyReqs[0]?.body.privacy).toBe("private");

    const emailPayloads: Array<Record<string, unknown>> = [];
    const emailTransport = workEmailTransportFromEnv(
      { PLATFORM_ENV: "production", WORK_EMAIL_API_KEY: "resend-key" },
      clock,
      async (_input, init) => {
        emailPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Response.json({ id: "em_resend_1" });
      },
    );
    expect(emailTransport).toBeDefined();
    await emailTransport!.send({
      oppId: "opp-em-1",
      app: "peon",
      candidateId: "m1" as never,
      managerId: "m2" as never,
      candidateEmail: "cand@example.com",
      managerEmail: "mgr@example.com",
      subject: "Intro",
      at: WED_14_NYC,
    });
    expect(emailPayloads[0]?.to).toEqual(["cand@example.com"]);
    expect(emailPayloads[0]?.cc).toEqual(["mgr@example.com"]);

    expect(parseWorkEmailWebhookEvent({
      type: "email.bounced",
      data: { tags: [{ name: "opportunity_id", value: "opp-tag-9" }], to: ["Bob@Example.com"], reason: "bounce" },
    })).toEqual({
      kind: "hard_bounce",
      oppId: "opp-tag-9",
      email: "bob@example.com",
      reason: "bounce",
    });
  });

  test("work-comms deduplicates recipients, sends Resend tags, supports Daily.co /rooms, and enforces LeakGuard", async () => {
    const clock = new SimClock(WED_14_NYC);
    const seen: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      seen.push({ url, method: init?.method ?? "GET", body });
      if (url.endsWith("/rooms")) {
        return new Response(JSON.stringify({ name: "room-daily-1", url: "https://ntwrk.daily.co/room-daily-1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "em-1" }), { status: 200 });
    };

    const emailTransport = workEmailTransportFromEnv({
      PLATFORM_ENV: "dev",
      WORK_EMAIL_API_URL: "http://127.0.0.1:4100/work-email",
      WORK_EMAIL_API_KEY: "test-email-key",
    }, clock, mockFetch)!;

    // LeakGuard blocks canary tokens in subject before HTTP fetch is ever called.
    const blocked = await emailTransport.send({
      oppId: "opp-leak",
      app: "peon",
      candidateId: "cand",
      managerId: "mgr",
      candidateEmail: "cand@example.com",
      managerEmail: "mgr@example.com",
      subject: "Role intro QX-4821-ORCHID",
      at: clock.now(),
    });
    expect(blocked).toEqual({ ok: false, error: "leak_guard_blocked" });
    expect(seen).toHaveLength(0);

    const okEmail = await emailTransport.send({
      oppId: "opp-ok",
      app: "peon",
      candidateId: "cand",
      managerId: "mgr",
      candidateEmail: "cand@example.com",
      managerEmail: "mgr@example.com",
      subject: "Staff Engineer intro",
      at: clock.now(),
    });
    expect(okEmail.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.body.to).toEqual(["cand@example.com"]);
    expect(seen[0]!.body.cc).toEqual(["mgr@example.com"]);
    expect(seen[0]!.body.tags).toEqual([
      { name: "opportunity_id", value: "opp-ok" },
      { name: "app", value: "peon" },
    ]);

    const dailyTransport = videoMeetingTransportFromEnv({
      PLATFORM_ENV: "dev",
      VIDEO_MEETING_PROVIDER: "daily",
      VIDEO_MEETING_API_URL: "http://127.0.0.1:4100/v1",
      VIDEO_MEETING_API_KEY: "test-daily-key",
    }, clock, mockFetch)!;
    const blockedVideo = await dailyTransport.create({
      oppId: "opp-vid-leak",
      app: "peon",
      candidateId: "cand",
      managerId: "mgr",
      startAt: clock.now() + 2 * HOUR,
      title: "Call me at 212-555-0199",
    });
    expect(blockedVideo).toEqual({ ok: false, error: "leak_guard_blocked" });

    const createdRoom = await dailyTransport.create({
      oppId: "opp-vid-ok",
      app: "peon",
      candidateId: "cand",
      managerId: "mgr",
      startAt: clock.now() + 2 * HOUR,
      title: "Staff Engineer chat",
    });
    expect(createdRoom.ok).toBe(true);
    expect(createdRoom.id).toBe("room-daily-1");
    expect(createdRoom.url).toBe("https://ntwrk.daily.co/room-daily-1");
    expect(seen[1]!.url).toBe("http://127.0.0.1:4100/v1/rooms");
  });

  test("approvedBookingLinks returns both workVideoLink and calendarLink for ScheduledVideo reveals", async () => {
    const w = new Mini([
      { id: "m1", name: "Chris Lin", age: 30 },
      { id: "m2", name: "Maya Ross", age: 31 },
    ], { app: "peon", city: "nyc", probes: false });
    await w.onboard("m1", "m2");
    const net = w.net;
    const now = w.clock.now();
    const slot = now + 24 * HOUR;
    const videoUrl = "https://ntwrk.daily.co/room-abc123";
    const calUrl = "https://peon.biz/cal/abc123.def456.ics";
    net.opps.set("opp-vid-cal", {
      id: "opp-vid-cal",
      origin: "engine",
      kind: "intro",
      category: "work",
      lane: "Hire",
      objective: "Staff Engineer video intro",
      participants: ["m1", "m2"],
      status: new Map([["m1", "yes"], ["m2", "yes"]]),
      stage: "scheduled",
      createdAt: now,
      meetingAt: slot,
      primed: new Set(["m1", "m2"]),
      workIntro: {
        channel: "ScheduledVideo",
        videoSlotAt: slot,
        videoUrl,
        followupDueAt: slot + 48 * HOUR,
      },
    } as never);
    const body = `You're booked for a video call: ${videoUrl} Add to calendar: ${calUrl}`;
    const links = net.approvedBookingLinks("opp-vid-cal", "m1", body, "msg-1");
    expect(links).toContain(videoUrl);
    expect(links).toContain(calUrl);
    net.opps.get("opp-vid-cal")!.teenRuleAt = now;
    expect(net.approvedBookingLinks("opp-vid-cal", "m1", body, "msg-1")).not.toContain(calUrl);
  });
});

describe.skipIf(!pgAvailable)("Coordination P0/P1/P2 Postgres & HTTP integration regressions", () => {
  let dbUrl = "";
  let sql!: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("coord_upgrades");
    sql = new SQL({ url: dbUrl, max: 6 });
    await seedCity(sql, "nyc");
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  }, T);

  test("/internal/turn replay with NETWORK_EXTERNAL_FALLBACK=1 returns 200 with identical body", async () => {
    const clock = new SimClock(WED_14_NYC);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: TURN_SECRET,
        NETWORK_EXTERNAL_FALLBACK: "1",
      },
      networks: [{ id: "friends:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const phone = "+12125550191";
      const joined = await svc.accounts.join(APPS.friends, { e164: phone, personId: null }, {
        firstName: "Nora", age: 29, homeCity: "nyc", consent: { sms: true, wording: APPS.friends.consent.text },
      });
      expect(joined.ok).toBe(true);
      const reqPayload: TurnRequest = {
        messageId: "turn-fallback-replay-1",
        app: "friends",
        from: phone,
        to: null,
        channel: "blooio",
        transport: "imessage",
        text: "anything fun tonight",
        receivedAt: clock.now(),
      };
      const tonight = await signTurn(reqPayload);
      const empty = await svc.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", ...tonight }));
      expect(empty.status).toBe(200);
      const tonightReplies = (await empty.json() as { replies: string[] }).replies;
      expect(tonightReplies).toHaveLength(1);
      expect(tonightReplies[0]).not.toContain("Found outside The Network");
      clock.advance(5_000);
      const signed = await signTurn({ ...reqPayload, text: "anything fun this week", messageId: "turn-fallback-week", receivedAt: clock.now() });
      const first = await svc.fetch(new Request(`http://localhost${TURN_PATH}`, {
        method: "POST",
        headers: signed.headers,
        body: signed.body,
      }));
      expect(first.status).toBe(200);
      const firstJson = (await first.json()) as { replies: string[] };
      expect(firstJson.replies).toHaveLength(1);
      expect(firstJson.replies[0]).toContain("Found outside The Network");

      clock.advance(5_000);
      const replay = await svc.fetch(new Request(`http://localhost${TURN_PATH}`, {
        method: "POST",
        headers: signed.headers,
        body: signed.body,
      }));
      expect(replay.status).toBe(200);
      const replayJson = (await replay.json()) as { replies: string[] };
      expect(replayJson.replies).toEqual(firstJson.replies);

      const courtesyReplies: Array<[string, string]> = [];
      for (const [i, text] of ["save 1, thanks!", "more thanks", "report 2 thank you", "skip thx"].entries()) {
        clock.advance(5_000);
        const turn = await signTurn({ ...reqPayload, messageId: `turn-fallback-courtesy-${i}`, text, receivedAt: clock.now() });
        const res = await svc.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: turn.headers, body: turn.body }));
        expect(res.status).toBe(200);
        courtesyReplies.push([text, ((await res.json()) as { replies: string[] }).replies.join(" | ")]);
      }
      expect(courtesyReplies.map(([text, reply]) => [text, /^Saved #1 |^Found outside The Network|^That's all the public options|^Thanks — reported and hidden #2 |^Got it — skipped/.test(reply)])).toEqual([
        ["save 1, thanks!", true],
        ["more thanks", true],
        ["report 2 thank you", true],
        ["skip thx", true],
      ]);
    } finally {
      await svc.close();
    }
  }, T);

  test("join converts matching external prospect, closes sourcing ticket, enforces ALLOWED_SOURCING_TRANSITIONS, and tracks recontact_count", async () => {
    const clock = new SimClock(WED_14_NYC);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "slop:nyc" }, { id: "friends:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      log: () => {},
    });
    await svc.start();
    try {
      const requester = await svc.accounts.join(APPS.slop, { e164: "+12125550192", personId: null }, {
        firstName: "Maya", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.slop.consent.text },
      });
      expect(requester.ok).toBe(true);
      if (!requester.ok) return;
      const prospectPhone = "+12125550193";
      const prospectPhoneHash = svc.accounts.phoneHash(prospectPhone);

      const upserted = await svc.meetup.upsertExternalProspect("slop", {
        id: "ep-conv-1",
        city: "nyc",
        sourcePlatform: "bumble",
        assignedPersonaId: "nyc-f",
        dedupeHash: "dedupe-conv-1",
        phoneHash: prospectPhoneHash,
        firstName: "Liam",
        statedAge: 31,
        consentState: "intro_future_optin",
        expiresAt: clock.now() + 7 * DAY,
        recontactCount: 1,
      });
      expect(upserted).toEqual({ ok: true, id: "ep-conv-1" });

      const eligible = await svc.meetup.listEligibleExternalProspects("nyc", "slop", clock.now());
      const found = eligible.find(p => p.id === "ep-conv-1");
      expect(found?.recontactCount).toBe(1);

      expect(await svc.meetup.upsertSourcingTicket("slop", {
        id: "tkt-conv-1",
        appId: "slop",
        city: "nyc",
        memberId: requester.membership.memberId,
        prospectId: "ep-conv-1",
        prospectDedupeHash: "dedupe-conv-1",
        assignedPersonaId: "nyc-f",
        state: "member_sparse",
        nowMs: clock.now(),
      })).toEqual({ ok: true, id: "tkt-conv-1" });

      expect(await svc.meetup.upsertSourcingTicket("slop", {
        id: "tkt-conv-1",
        appId: "slop",
        city: "nyc",
        memberId: requester.membership.memberId,
        prospectId: "ep-conv-1",
        prospectDedupeHash: "dedupe-conv-1",
        assignedPersonaId: "nyc-f",
        state: "quality_gate",
        nowMs: clock.now(),
      })).toEqual({ ok: false, reason: "invalid_transition" });

      expect(await svc.meetup.upsertSourcingTicket("slop", {
        id: "tkt-conv-1",
        appId: "slop",
        city: "nyc",
        memberId: requester.membership.memberId,
        prospectId: "ep-conv-1",
        prospectDedupeHash: "dedupe-conv-1",
        assignedPersonaId: "nyc-f",
        state: "brief_review",
        nowMs: clock.now(),
      })).toEqual({ ok: true, id: "tkt-conv-1" });

      const joinedProspect = await svc.accounts.join(APPS.slop, { e164: prospectPhone, personId: null }, {
        firstName: "Liam", age: 31, homeCity: "nyc", consent: { sms: true, wording: APPS.slop.consent.text },
      });
      expect(joinedProspect.ok).toBe(true);
      if (!joinedProspect.ok) return;

      const [prospectRow] = await sql<{ converted_member_id: string | null }[]>`
        select converted_member_id from platform.external_prospects where id = 'ep-conv-1'
      `;
      expect(prospectRow?.converted_member_id).toBe(joinedProspect.membership.memberId);

      const [ticketRow] = await sql<{ state: string; closed_reason: string | null }[]>`
        select state, closed_reason from platform.external_sourcing_tickets where id = 'tkt-conv-1'
      `;
      expect(ticketRow).toEqual({ state: "closed", closed_reason: "converted" });

      const invitedPhone = "+12125550223";
      const invitedPhoneHash = svc.accounts.phoneHash(invitedPhone);
      const upsertedInvited = await svc.meetup.upsertExternalProspect("slop", {
        id: "ep-conv-invited-1",
        city: "nyc",
        sourcePlatform: "hinge",
        assignedPersonaId: "nyc-f",
        dedupeHash: "dedupe-conv-invited-1",
        phoneHash: invitedPhoneHash,
        firstName: "Noel",
        statedAge: 32,
        consentState: "intro_future_optin",
        expiresAt: clock.now() + 7 * DAY,
        recontactCount: 0,
      });
      expect(upsertedInvited.ok).toBe(true);
      await svc.meetup.upsertSourcingTicket("slop", {
        id: "tkt-conv-invited-1",
        appId: "slop",
        city: "nyc",
        memberId: requester.membership.memberId,
        prospectId: "ep-conv-invited-1",
        prospectDedupeHash: "dedupe-conv-invited-1",
        assignedPersonaId: "nyc-f",
        state: "member_sparse",
        nowMs: clock.now(),
      });
      const ntwrkOnly = await svc.accounts.join(APPS.friends, { e164: invitedPhone, personId: null }, {
        firstName: "Noel", age: 32, homeCity: "nyc", consent: { sms: true, wording: APPS.friends.consent.text },
      });
      expect(ntwrkOnly.ok).toBe(true);
      if (!ntwrkOnly.ok) return;
      const [invitedRow] = await sql<{ converted_member_id: string | null }[]>`
        select converted_member_id from platform.external_prospects where id = 'ep-conv-invited-1'
      `;
      expect(invitedRow?.converted_member_id).toBe(ntwrkOnly.membership.memberId);
      const [invitedTicketRow] = await sql<{ state: string; closed_reason: string | null }[]>`
        select state, closed_reason from platform.external_sourcing_tickets where id = 'tkt-conv-invited-1'
      `;
      expect(invitedTicketRow).toEqual({ state: "closed", closed_reason: "converted" });
    } finally {
      await svc.close();
    }
  }, T);

  test("WarmEmail and ScheduledVideo async transports dispatch over HTTP and ingest bounce webhook", async () => {
    const emailCalls: Array<Record<string, unknown>> = [];
    const videoCalls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    const stub = await serveHttp({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async req => {
        const u = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (u.pathname === "/work-email/send") {
          emailCalls.push(body);
          return Response.json({ ok: true, id: "em_1", sentAt: WED_14_NYC + 1000 });
        }
        if (u.pathname.startsWith("/video/meetings")) {
          videoCalls.push({ method: req.method, path: u.pathname, body });
          return Response.json({ ok: true, id: "vid_1", url: "https://meet.example.com/async-room-1" });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });
    const base = `http://127.0.0.1:${stub.port}`;
    const clock = new SimClock(WED_14_NYC);
    const webhookKeyBytes = Buffer.from("work-email-webhook-secret-32byte");
    const webhookSecret = `whsec_${webhookKeyBytes.toString("base64")}`;
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        WORK_EMAIL_API_URL: `${base}/work-email`,
        WORK_EMAIL_API_KEY: "work-email-secret",
        WORK_EMAIL_WEBHOOK_SECRET: webhookSecret,
        VIDEO_MEETING_API_URL: `${base}/video`,
        VIDEO_MEETING_API_KEY: "video-secret",
      },
      networks: [{ id: "peon:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const rt = svc.runtimeFor("peon")!;
      const cand = await svc.accounts.join(APPS.peon, { e164: "+12125550194", personId: null }, {
        firstName: "Sam", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      const mgr = await svc.accounts.join(APPS.peon, { e164: "+12125550195", personId: null }, {
        firstName: "Alex", age: 35, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      expect(cand.ok && mgr.ok).toBe(true);
      if (!cand.ok || !mgr.ok) return;
      const candId = cand.membership.memberId;
      const mgrId = mgr.membership.memberId;
      await rt.scoped(async tx => {
        await tx`insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
          values ('peon', ${candId}, 'email', 'sam@example.com', true), ('peon', ${mgrId}, 'email', 'alex@example.com', true)
          on conflict do nothing`;
      });
      await rt.identities();
      await rt.unitOfWork(n => {
        const net = n as unknown as {
          members: Map<string, { stage: string; verified?: boolean }>;
          fromProposal(p: Record<string, unknown>, origin: string, now: number): void;
          reveal(o: ReturnType<typeof n.opps.get>): void;
        };
        for (const id of [candId, mgrId]) {
          const m = net.members.get(id);
          if (m) {
            m.stage = "active";
            m.verified = true;
          }
        }
        net.fromProposal({
          id: "opp-work-email-async",
          kind: "intro",
          participants: [candId, mgrId],
          alternates: [],
          objective: "Staff engineer intro",
          category: "professional",
          city: "nyc",
          window: { start: clock.now(), end: clock.now() + 7 * DAY },
          score: 0.9,
          components: { fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.9, timingFit: 0.9, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
          exploration: false,
          explanations: { [candId]: "good fit", [mgrId]: "good fit" },
          generator: "test",
          createdAt: clock.now(),
        }, "player", clock.now());
        const opp = n.opps.get("opp-work-email-async")!;
        approveWorkFixture(n, opp.id);
        opp.stage = "probing";
        opp.primed.add(candId);
        opp.primed.add(mgrId);
        opp.contacted.add(candId);
        opp.contacted.add(mgrId);
        opp.status.set(candId, "available");
        opp.status.set(mgrId, "available");
        net.reveal(opp);
      });

      expect(emailCalls).toHaveLength(1);
      expect(emailCalls[0]?.opportunityId).toBe("opp-work-email-async");
      expect(emailCalls[0]?.to).toEqual(["sam@example.com"]);
      expect(emailCalls[0]?.cc).toEqual(["alex@example.com"]);
      const afterEmail = await rt.readState(n => n.opps.get("opp-work-email-async")?.workIntro);
      expect(afterEmail?.channel).toBe("WarmEmail");
      expect(afterEmail?.emailSentAt).toBe(WED_14_NYC + 1000);

      const bounceBody = JSON.stringify({ type: "email.bounced", data: { opportunityId: "opp-work-email-async", reason: "mailbox_full" } });
      const rejectedApiKeyRes = await svc.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer work-email-secret",
        },
        body: bounceBody,
      }));
      expect(rejectedApiKeyRes.status).toBe(401);

      const svixId = "msg_svix_1";
      const svixTs = String(Math.floor(clock.now() / 1000));
      const { createHmac } = await import("node:crypto");
      const svixSig = `v1,${createHmac("sha256", webhookKeyBytes).update(`${svixId}.${svixTs}.${bounceBody}`, "utf8").digest("base64")}`;
      const bounceRes = await svc.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": svixId,
          "svix-timestamp": svixTs,
          "svix-signature": svixSig,
        },
        body: bounceBody,
      }));
      expect(bounceRes.status).toBe(200);
      expect(await bounceRes.json()).toEqual({ ok: true, kind: "hard_bounce", bounced: true, oppId: "opp-work-email-async" });
      const afterBounce = await rt.readState(n => n.opps.get("opp-work-email-async")?.workIntro);
      expect(afterBounce?.emailBounced).toBe(true);

      const cand2 = await svc.accounts.join(APPS.peon, { e164: "+12125550199", personId: null }, {
        firstName: "Taylor", age: 31, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      const mgr2 = await svc.accounts.join(APPS.peon, { e164: "+12125550198", personId: null }, {
        firstName: "Jordan", age: 34, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      expect(cand2.ok && mgr2.ok).toBe(true);
      if (!cand2.ok || !mgr2.ok) return;
      const cand2Id = cand2.membership.memberId;
      const mgr2Id = mgr2.membership.memberId;
      clock.advance(9 * HOUR);
      await rt.identities();
      await rt.unitOfWork(n => {
        const net = n as unknown as {
          members: Map<string, { stage: string; verified?: boolean }>;
          fromProposal(p: Record<string, unknown>, origin: string, now: number): void;
          reveal(o: ReturnType<typeof n.opps.get>): void;
        };
        for (const id of [cand2Id, mgr2Id]) {
          const m = net.members.get(id);
          if (m) {
            m.stage = "active";
            m.verified = true;
          }
        }
        net.fromProposal({
          id: "opp-work-video-async",
          kind: "intro",
          participants: [cand2Id, mgr2Id],
          alternates: [],
          objective: "Video intro for founding engineer",
          category: "professional",
          city: "nyc",
          window: { start: clock.now(), end: clock.now() + 7 * DAY },
          score: 0.9,
          components: { fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.9, timingFit: 0.9, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
          exploration: false,
          explanations: { [cand2Id]: "good fit", [mgr2Id]: "good fit" },
          generator: "test",
          createdAt: clock.now(),
        }, "player", clock.now());
        const opp = n.opps.get("opp-work-video-async")!;
        approveWorkFixture(n, opp.id);
        const videoSlot = clock.now() + 16 * HOUR;
        opp.stage = "probing";
        opp.tags = ["video"];
        opp.picks = { [cand2Id]: [videoSlot], [mgr2Id]: [videoSlot] };
        opp.primed.add(cand2Id);
        opp.primed.add(mgr2Id);
        opp.contacted.add(cand2Id);
        opp.contacted.add(mgr2Id);
        opp.status.set(cand2Id, "available");
        opp.status.set(mgr2Id, "available");
        net.reveal(opp);
      });
      expect(videoCalls.length).toBeGreaterThanOrEqual(1);
      expect(videoCalls[0]?.path).toBe("/video/meetings");
      const afterVideo = await rt.readState(n => n.opps.get("opp-work-video-async")?.workIntro);
      expect(afterVideo?.channel).toBe("ScheduledVideo");
      expect(afterVideo?.videoUrl).toBe("https://meet.example.com/async-room-1");
      const owner = { app: APPS.peon, memberId: cand2Id, e164: "+12125550199" };
      const requestCalendar = () => rt.scoped(tx => issueCalendarInvite(tx, svc.accountsFor(tx), owner, rt.pg.id, {}, "https://peon.biz", clock.now()));
      const event = () => rt.readState(n => n.calendarEventFor("opp-work-video-async", cand2Id));
      const notices = () => rt.readState(n => n.opps.get("opp-work-video-async")!.bookedTold?.filter(id => id === cand2Id) ?? []);
      expect.soft(await notices()).toEqual([]);
      expect((await event())?.videoUrl).toBeUndefined();
      expect(!!(await requestCalendar())?.link).toBe(false);
      await rt.unitOfWork(n => {
        const opp = n.opps.get("opp-work-video-async")!;
        opp.bookedTold = [cand2Id];
      });
      expect((await event())?.videoUrl).toBeUndefined();
      expect(!!(await requestCalendar())?.link).toBe(false);
      clock.advance(10 * HOUR);
      await rt.tick();
      expect(await notices()).toEqual([cand2Id]);
      expect((await event())?.videoUrl).toBe(afterVideo?.videoUrl);
      const invite = await requestCalendar();
      expect(invite?.link).toContain("https://peon.biz/api/calendar/invite?code=");
      const token = new URL(invite!.link!).searchParams.get("code")!;
      const file = () => rt.scoped(tx => requestedCalendarFile(tx, svc.accountsFor(tx), APPS.peon, token, () => clock.now()));
      const replay = () => rt.scoped(tx => calendarReplyCurrent(tx, svc.accountsFor(tx), owner, invite!.body, () => clock.now()));
      expect(await replay()).toBe(true);
      expect(await (await file()).text()).toContain("URL:https://meet.example.com/async-room-1");
      await rt.unitOfWork(n => {
        n.opps.get("opp-work-video-async")!.workIntro!.videoUrl = "room unavailable";
      });
      expect.soft((await requestCalendar())?.link).toBeUndefined();
      expect.soft(await replay()).toBe(false);
      expect.soft((await file()).status).toBe(404);
      await rt.unitOfWork(n => {
        const intro = n.opps.get("opp-work-video-async")!.workIntro!;
        intro.videoUrl = "https://meet.example.com/async-room-1";
        delete intro.videoSlotAt;
      });
      expect.soft((await requestCalendar())?.link).toBeUndefined();
      expect.soft((await file()).status).toBe(404);
      expect(videoCalls).toHaveLength(1);
    } finally {
      await svc.close();
      await stub.stop();
    }
  }, T);

  test("WarmEmail tags a dotted peon opp id in Resend's tag charset and maps its bounce back", async () => {
    const emailCalls: Array<Record<string, unknown>> = [];
    const stub = await serveHttp({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async req => {
        const body = (await req.json().catch(() => ({}))) as { tags?: Array<{ name: string; value: string }> };
        if (!(body.tags ?? []).every(tag => /^[A-Za-z0-9_-]+$/.test(tag.name) && /^[A-Za-z0-9_-]+$/.test(tag.value))) {
          return Response.json({ name: "validation_error" }, { status: 422 });
        }
        emailCalls.push(body);
        return Response.json({ id: "em_tag_1" });
      },
    });
    const clock = new SimClock(WED_14_NYC);
    const webhookKeyBytes = Buffer.from("work-email-webhook-secret-32byte");
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        WORK_EMAIL_API_URL: `http://127.0.0.1:${stub.port}/emails`,
        WORK_EMAIL_API_KEY: "work-email-secret",
        WORK_EMAIL_WEBHOOK_SECRET: `whsec_${webhookKeyBytes.toString("base64")}`,
      },
      networks: [{ id: "peon:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const rt = svc.runtimeFor("peon")!;
      const cand = await svc.accounts.join(APPS.peon, { e164: "+12125550231", personId: null }, {
        firstName: "Robin", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      const mgr = await svc.accounts.join(APPS.peon, { e164: "+12125550232", personId: null }, {
        firstName: "Casey", age: 35, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      expect(cand.ok && mgr.ok).toBe(true);
      if (!cand.ok || !mgr.ok) return;
      const candId = cand.membership.memberId;
      const mgrId = mgr.membership.memberId;
      await rt.scoped(async tx => {
        await tx`insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
          values ('peon', ${candId}, 'email', 'robin@example.com', true), ('peon', ${mgrId}, 'email', 'casey@example.com', true)
          on conflict do nothing`;
      });
      await rt.identities();
      const oppId = "peon.nw-7-1";
      await rt.unitOfWork(n => {
        const net = n as unknown as {
          members: Map<string, { stage: string; verified?: boolean }>;
          fromProposal(p: Record<string, unknown>, origin: string, now: number): void;
          reveal(o: ReturnType<typeof n.opps.get>): void;
        };
        for (const id of [candId, mgrId]) {
          const m = net.members.get(id);
          if (m) {
            m.stage = "active";
            m.verified = true;
          }
        }
        net.fromProposal({
          id: oppId,
          kind: "intro",
          participants: [candId, mgrId],
          alternates: [],
          objective: "Staff engineer intro",
          category: "professional",
          city: "nyc",
          window: { start: clock.now(), end: clock.now() + 7 * DAY },
          score: 0.9,
          components: { fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.9, timingFit: 0.9, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
          exploration: false,
          explanations: { [candId]: "good fit", [mgrId]: "good fit" },
          generator: "test",
          createdAt: clock.now(),
        }, "player", clock.now());
        const opp = n.opps.get(oppId)!;
        approveWorkFixture(n, opp.id);
        opp.stage = "probing";
        opp.primed.add(candId);
        opp.primed.add(mgrId);
        opp.contacted.add(candId);
        opp.contacted.add(mgrId);
        opp.status.set(candId, "available");
        opp.status.set(mgrId, "available");
        net.reveal(opp);
      });

      expect(emailCalls).toHaveLength(1);
      const tag = (emailCalls[0]?.tags as Array<{ name: string; value: string }>).find(t => t.name === "opportunity_id")!;
      expect(tag.value).toBe("peon_nw-7-1");
      const afterEmail = await rt.readState(n => n.opps.get(oppId)?.workIntro);
      expect(afterEmail?.channel).toBe("WarmEmail");

      const bounceBody = JSON.stringify({ type: "email.bounced", data: { email_id: "em_tag_1", tags: [tag], reason: "bounce" } });
      const svixId = "msg_svix_tag_1";
      const svixTs = String(Math.floor(clock.now() / 1000));
      const svixSig = `v1,${createHmac("sha256", webhookKeyBytes).update(`${svixId}.${svixTs}.${bounceBody}`, "utf8").digest("base64")}`;
      const bounceRes = await svc.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", "svix-id": svixId, "svix-timestamp": svixTs, "svix-signature": svixSig },
        body: bounceBody,
      }));
      expect(await bounceRes.json()).toEqual({ ok: true, kind: "hard_bounce", bounced: true, oppId });
      expect((await rt.readState(n => n.opps.get(oppId)?.workIntro))?.emailBounced).toBe(true);
    } finally {
      await svc.close();
      await stub.stop();
    }
  }, T);

  test("external event anchor drop promotes co-anchor when backup exists and notifies all participants when cancelled", async () => {
    const clock = new SimClock(WED_14_NYC);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friends:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      log: () => {},
    });
    await svc.start();
    try {
      const m1 = await svc.accounts.join(APPS.friends, { e164: "+12125550196", personId: null }, {
        firstName: "Eva", age: 28, homeCity: "nyc", consent: { sms: true, wording: APPS.friends.consent.text },
      });
      const m2 = await svc.accounts.join(APPS.friends, { e164: "+12125550197", personId: null }, {
        firstName: "Dan", age: 29, homeCity: "nyc", consent: { sms: true, wording: APPS.friends.consent.text },
      });
      expect(m1.ok && m2.ok).toBe(true);
      if (!m1.ok || !m2.ok) return;
      const venue = ALL_SEED_VENUES.find(v => v.city === "nyc" && v.walkInGroupCapacity >= 8)!;
      await svc.meetup.upsertVenue(venue);
      const startAt = clock.now() + 48 * HOUR;
      await svc.meetup.upsertExternalEvent({
        id: "ev-failover-1",
        reviewItemId: "synthetic-failover-review",
        externalEventId: "confirmed-luma-event",
        city: "nyc",
        appId: "friends",
        source: "host_native",
        platform: "luma",
        title: "East Village Coffee Meetup",
        venueId: venue.id,
        startAt,
        endAt: startAt + 2 * HOUR,
        anchorMemberId: m1.membership.memberId,
        confirmedNetworkAnchors: 1,
        confirmedNetworkTotal: 2,
        approvedExternalCap: 4,
        externalCrowdDisclosed: true,
        reviewApproved: true,
        status: "draft",
      });
      const pub = await svc.meetup.publishExternalEvent("friends", "ev-failover-1", clock.now());
      expect(pub.ok).toBe(true);
      await svc.meetup.upsertMeetupArrival("friends", {
        opportunityId: "ev-failover-1",
        memberId: m2.membership.memberId,
        state: "en_route",
        updatedAt: clock.now(),
      });
      await sql`
        insert into platform.external_event_rsvps (id, event_id, platform, guest_external_id, first_name, stated_age, status)
        values ('rsvp-fo-1', 'ev-failover-1', 'luma', 'g-fo-1', 'G1', 27, 'approved'),
               ('rsvp-fo-2', 'ev-failover-1', 'luma', 'g-fo-2', 'G2', 28, 'approved')
      `;

      const promoted = await svc.handleExternalEventAnchorDrop("friends", m1.membership.memberId);
      expect(promoted).toHaveLength(1);
      expect(promoted[0]?.action).toBe("promoted_co_anchor");
      expect(promoted[0]?.newAnchorMemberId).toBe(m2.membership.memberId);

      const cancelled = await svc.handleExternalEventAnchorDrop("friends", m2.membership.memberId);
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]?.action).toBe("cancelled_no_anchor");
      const [hold] = await sql<{ status: string }[]>`
        select status from platform.venue_concurrent_holds where opportunity_id = 'ext_event:ev-failover-1'
      `;
      expect(hold?.status).toBe("released");
    } finally {
      await svc.close();
    }
  }, T);

  test("proactiveColdStartFallbackTick leaves sparse tickets unassigned before a cached prospect has approval and cooldown", async () => {
    await seedCity(sql, "sf");
    const clock = new SimClock(WED_14_NYC);
    const judge = simulatedServiceJudge({ exceptions: false });
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: TURN_SECRET,
        NETWORK_EXTERNAL_FALLBACK: "1",
      },
      networks: [{ id: "slop:sf", matchingEnabled: true }],
      devMatching: ["slop:sf"],
      tokens: "reviewer:scout-tok",
      consoleToken: "scout-tok",
      reviewJudge: {
        ...judge, judge: (packet, opts) => (packet.kind === "member_probed" ? holdEveryItem.judge : judge).judge(packet, opts),
      },
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const rt = svc.runtimeFor("slop")!;
      const joined = await svc.accounts.join(APPS.slop, { e164: "+12125550211", personId: null }, {
        firstName: "Claire", age: 29, homeCity: "sf", neighborhood: "Hayes Valley", consent: { sms: true, wording: APPS.slop.consent.text },
      });
      expect(joined.ok).toBe(true);
      if (!joined.ok) return;
      const memberId = joined.membership.memberId;

      await rt.scoped(async tx => {
        await tx`
          insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance)
          values
            ('fac-optin', 'slop', ${memberId}, 'preference', 'open to external matchmaker scouting', array['slop:gender:woman', 'slop:seeks:man', 'interest:jazz'], 'confirmed', 'matchable', 'member', 'said'),
            ('fac-priv', 'slop', ${memberId}, 'preference', 'secret-diary-phrase-xyz', array['private_note'], 'confirmed', 'agent_private', 'member', 'said')
          on conflict do nothing
        `;
      });

      await rt.unitOfWork(n => {
        const net = n as unknown as { members: Map<string, { stage: string; verified?: boolean }>; dirty: boolean };
        const m = net.members.get(memberId);
        if (m) {
          m.stage = "active";
          m.verified = true;
          net.dirty = true;
        }
      });

      const prospectUpsert = await svc.meetup.upsertExternalProspect("slop", {
        id: "ep-cold-1",
        city: "sf",
        sourcePlatform: "hinge",
        assignedPersonaId: "sf-m",
        dedupeHash: "dedupe-cold-1",
        firstName: "Owen",
        statedAge: 30,
        gender: "man",
        seeks: ["woman"],
        neighborhood: "Hayes Valley",
        facets: { interest: "jazz" },
        consentState: "intro_future_optin",
        expiresAt: clock.now() + 20 * DAY,
        recontactCount: 0,
      });
      expect(prospectUpsert.ok).toBe(true);

      clock.advance(36 * HOUR);
      const say = async (messageId: string, text: string) => {
        clock.advance(MINUTE);
        const signed = await signTurn({ messageId, text, app: "slop", from: "+12125550211", to: null, channel: "blooio",
          transport: "imessage", receivedAt: clock.now() });
        const response = await svc.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", ...signed }));
        expect(response.status).toBe(200);
        return response.json() as Promise<{ replies: string[] }>;
      };
      expect((await say("scout-yes", "matchmaker yes")).replies.join(" ")).toContain("can look");
      const delivered = await svc.proactiveColdStartFallbackTick(rt);
      expect(delivered).toBeGreaterThanOrEqual(1);

      const [ticket] = await sql<{ prospect_id: string | null; assigned_persona_id: string; state: string }[]>`
        select prospect_id, assigned_persona_id, state
        from platform.external_sourcing_tickets
        where id = ${`sourcing:slop:sf:${memberId}`}
      `;
      expect(ticket).toEqual({
        prospect_id: null,
        assigned_persona_id: expect.stringMatching(/^sf-/),
        state: "member_sparse",
      });

      const [prospectRow] = await sql<{ recontact_count: number }[]>`
        select recontact_count from platform.external_prospects where id = 'ep-cold-1'
      `;
      expect(prospectRow?.recontact_count).toBe(0);

      const post = async (path: string, input: Record<string, unknown>, named = false) => svc.fetch(new Request(`http://localhost/apps/slop/matchmakers/${path}`, {
        method: "POST",
        headers: { authorization: "Bearer scout-tok", "content-type": "application/json", ...(named ? { "x-network-staff-id": "reviewer@example.test" } : {}) },
        body: JSON.stringify(input),
      }));
      const id = `sourcing:slop:sf:${memberId}`;
      const transition = (body: Record<string, unknown>, named = true) => post(`tickets/${encodeURIComponent(id)}/transition`, body, named);
      expect((await post("prospects", {
        id: "ep-fresh", assignedPersonaId: ticket!.assigned_persona_id, dedupeHash: "new-dedupe",
        sourcePlatform: "hinge", statedAge: 29, firstName: "Sam", city: "sf",
      })).status).toBe(201);
      const [fresh] = await sql`select consent_state from platform.external_prospects where id = 'ep-fresh'`;
      expect.soft(fresh?.consent_state).toBe("none");
      expect((await transition({ state: "brief_review" })).status).toBe(200);
      expect((await transition({ state: "scouting", reviewApproved: true, reviewItemId: "made-up" })).status).toBe(403);

      expect((await transition({ state: "scouting" }, false)).status).toBe(403);
      const scout = await transition({ state: "scouting" });
      expect(scout.status, await scout.text()).toBe(200);
      const reviewed = await svc.meetup.getSourcingTicket("slop", id);
      expect(reviewed?.reviewItemId).toBeTruthy();
      const [judged] = await sql`select verdict, reviewer from network.review_judgments where packet_hash = ${reviewed?.reviewItemId ?? ""}`;
      expect(judged).toMatchObject({ verdict: "approve", reviewer: "sim_review_judge" });
      const opener = { state: "prospect_qualifying", prospectId: "ep-fresh", prospectDedupeHash: "new-dedupe" };
      await sql`update platform.matchmaker_personas set status = 'degraded', daily_outbound_cap = 2,
        daily_outbound_count = 1, daily_outbound_day = timezone(tz, ${new Date(clock.now())}::timestamptz)::date
        where id = ${ticket!.assigned_persona_id}`;
      expect((await transition(opener)).status).toBe(403);
      await sql`update platform.matchmaker_personas set daily_outbound_day = daily_outbound_day - 1
        where id = ${ticket!.assigned_persona_id}`;
      const outreach = await transition(opener);
      expect(outreach.status, await outreach.text()).toBe(200);
      expect(await sql`select daily_outbound_count from platform.matchmaker_personas where id = ${ticket!.assigned_persona_id}`)
        .toEqual([{ daily_outbound_count: 1 }]);
      expect((await transition({ state: "prospect_soft_yes" })).status).toBe(403);
      expect((await post("prospects", {
        id: "ep-fresh", assignedPersonaId: ticket!.assigned_persona_id, dedupeHash: "new-dedupe",
        sourcePlatform: "hinge", statedAge: 29, firstName: "Sam", city: "sf", consentState: "intro_single_only",
      })).status).toBe(403);
      const edit = { id: "ep-fresh", assignedPersonaId: ticket!.assigned_persona_id, dedupeHash: "new-dedupe",
        sourcePlatform: "hinge", statedAge: 29, firstName: "Sam", city: "sf" };
      expect((await post("prospects", { ...edit, consentState: "intro_single_only", consentReceivedAt: clock.now() }, true)).status).toBe(201);
      expect((await post("prospects", { ...edit, neighborhood: "Mission" })).status).toBe(201);
      for (const state of ["prospect_soft_yes", "pair_review_desk"]) expect((await transition({ state })).status).toBe(200);
      const probe = { state: "member_probed", probeText: "Would you like to meet someone for coffee nearby?" };
      const held = await transition(probe);
      expect(held.status).toBe(403);
      const { heldPacket } = await held.json() as { heldPacket: string };
      expect(heldPacket).toBeTruthy();
      const decision = { ...probe, approveHeldPacket: heldPacket };
      expect((await transition(decision, false)).status).toBe(403);
      const route = `tickets/${encodeURIComponent(id)}/transition`;
      expect((await post(route, { ...decision, probeText: "A different text" }, true)).status).toBe(403);
      expect((await post(route, decision, true)).status).toBe(200);
      expect((await post(route, decision, true)).status).toBe(409);
      expect(await sql`select actor from network.staff_audit where action = 'approve_held_sourcing' and target_id = ${id}`)
        .toEqual([{ actor: "reviewer@example.test" }]);
      expect((await say("scout-no", "matchmaker no")).replies.join(" ")).toContain("won't look");
      expect((await svc.meetup.getSourcingTicket("slop", id))?.state).toBe("closed");
      expect((await say("scout-again", "matchmaker yes")).replies.join(" ")).toContain("can look");
      await svc.proactiveColdStartFallbackTick(rt);
      await svc.proactiveColdStartFallbackTick(rt);
      expect(await svc.meetup.countOpenSourcingTickets("slop", memberId)).toBe(1);
      expect((await svc.meetup.getSourcingTicket("slop", id))?.state).toBe("closed");
    } finally {
      await svc.close();
    }
  }, T);

  test("persisted video_update recovers across restart and updates scheduled video URL", async () => {
    let available = false;
    const updateCalls: Array<{ method: string; path: string; key: string | null }> = [];
    const stub = await serveHttp({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async req => {
        const u = new URL(req.url);
        if (u.pathname.startsWith("/video/meetings")) {
          updateCalls.push({ method: req.method, path: u.pathname, key: req.headers.get("idempotency-key") });
          if (updateCalls.length === 1) return new Response("unavailable", { status: 422 });
          if (!available) return new Response("later", { status: 503 });
          return Response.json({ ok: true, id: "vid_restarted", url: "https://meet.example.com/rescheduled-room-2" });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });
    const base = `http://127.0.0.1:${stub.port}`;
    const clock = new SimClock(WED_14_NYC);
    const sent: string[] = [];
    const adapter = new BlooioAdapter({ app: "peon", clock, from: "+12125550218", log: () => {}, provider: {
      kind: "sim", send: async request => {
        sent.push(request.text);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const makeSvc = () => new NetworkService({
      adapter: () => adapter,
      calendarLinks: true,
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        VIDEO_MEETING_API_URL: `${base}/video`,
        VIDEO_MEETING_API_KEY: "video-secret",
      },
      networks: [{ id: "peon:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    const original = clock.now() + 48 * HOUR;
    const changed = clock.now() + 72 * HOUR;
    let first = "", second = "", originalToken = "";
    const svc1 = makeSvc();
    await svc1.start();
    try {
      const rt1 = svc1.runtimeFor("peon")!;
      const c = await svc1.accounts.join(APPS.peon, { e164: "+12125550215", personId: null }, {
        firstName: "Rin", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      const m = await svc1.accounts.join(APPS.peon, { e164: "+12125550216", personId: null }, {
        firstName: "Sol", age: 35, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      expect(c.ok && m.ok).toBe(true);
      if (!c.ok || !m.ok) return;
      first = c.membership.memberId;
      second = m.membership.memberId;
      await adapter.engaged("+12125550215");
      await adapter.engaged("+12125550216");
      await rt1.unitOfWork(n => {
        const opp = {
          id: "opp-video-restart",
          kind: "intro",
          participants: [c.membership.memberId, m.membership.memberId],
          alternates: [],
          objective: "Rescheduled interview",
          category: "professional",
          city: "nyc",
          window: { start: clock.now(), end: clock.now() + 7 * DAY },
          score: 0.9,
          components: { fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.9, timingFit: 0.9, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
          exploration: false,
          explanations: { [c.membership.memberId]: "fit", [m.membership.memberId]: "fit" },
          generator: "test",
          createdAt: clock.now(),
        };
        const net = n as unknown as {
          fromProposal(p: Record<string, unknown>, origin: string, now: number): void;
          dirty: boolean;
        };
        for (const id of opp.participants) {
          const member = (n as unknown as { members: Map<string, { stage: string; verified: boolean }> }).members.get(id)!;
          member.stage = "active";
          member.verified = true;
        }
        net.fromProposal(opp, "player", clock.now());
        approveWorkFixture(n, opp.id);
        for (const id of opp.participants) {
          n.opps.get(opp.id)!.contacted.add(id);
          n.opps.get(opp.id)!.status.set(id, "yes");
        }
        const savedOpp = n.opps.get("opp-video-restart") as unknown as Record<string, unknown>;
        savedOpp.stage = "scheduled";
        savedOpp.workIntro = {
          introId: opp.id, app: "peon", candidateOptIn: true, managerOptIn: true, followupDueAt: clock.now() + 9 * DAY,
          channel: "ScheduledVideo",
          candidateId: c.membership.memberId,
          managerId: m.membership.memberId,
          videoSlotAt: original,
          videoUrl: "https://meet.example.com/old-room",
        };
        savedOpp.meetingAt = original;
        savedOpp.workIntroVideoMeetingId = "vid_orig";
        savedOpp.bookedTold = opp.participants;
        savedOpp.bookedAt = { [first]: clock.now(), [second]: clock.now() };
        const current = n.opps.get(opp.id)!;
        const link = svc1.calendarLinkFor("peon", current, first)!;
        originalToken = link.split("/cal/")[1]!.slice(0, -4);
        net.dirty = true;
      });
      const move = (startAt: number) => rt1.unitOfWork(n => {
        const current = n.opps.get("opp-video-restart")!;
        const change = n as unknown as {
          commitMeetingReschedule(o: typeof current, draft: RescheduleDraft, now: number): void;
        };
        change.commitMeetingReschedule(current, {
          ref: `change-room-${startAt}`, originalAt: original, proposedAt: startAt, revision: 0, expiresAt: clock.now() + DAY,
          roster: [first, second].sort(), offered: [first, second], accepted: [first, second],
        }, clock.now());
      });
      const originalMessage = "initial-vid-restart";
      await rt1.scoped(tx => tx`insert into network.messages (app_id,id,member_id,direction,channel,body,type,status,opportunity_id,proactive,system,ts)
        values ('peon',${originalMessage},${first},'outbound','imessage','https://meet.example.com/old-room','proposal','collected','opp-video-restart',false,false,${new Date(clock.now())})`);
      const stale = () => rt1.scoped(tx => originalBookingNoticeStale(tx, "peon", rt1.pg.id, [originalMessage], clock));
      expect(await stale()).toBe(false);
      expect((await svc1.renderCalendarIcs(originalToken)).status).toBe(200);
      await move(changed + DAY);
      expect(updateCalls).toHaveLength(1);
      expect(await rt1.readState(n => n.opps.get("opp-video-restart")!.meetingAt)).toBe(original);
      expect((await svc1.renderCalendarIcs(originalToken)).status).toBe(200);
      await rt1.deliver();
      await move(changed);
      expect(updateCalls).toHaveLength(2);
      const awaiting = await rt1.readState(n => n.opps.get("opp-video-restart")!);
      expect.soft(awaiting.meetingAt).toBe(original);
      expect.soft(awaiting.scheduleRevision ?? 0).toBe(0);
      expect.soft(await stale()).toBe(true);
      expect(await rt1.scoped(tx => tx`select meet_url from network.work_intros where opportunity_id='opp-video-restart'`))
        .toEqual([{ meet_url: null }]);
      expect.soft(await rt1.readState(n => !!n.calendarEventFor(awaiting.id, first))).toBe(false);
      expect.soft((await svc1.renderCalendarIcs(originalToken)).status).toBe(404);
      const owner = { app: APPS.peon, memberId: first, e164: "+12125550215" };
      expect.soft(await rt1.scoped(async tx => !!(await issueCalendarInvite(tx, svc1.accountsFor(tx), owner, rt1.pg.id, {}, "https://peon.biz", clock.now()))?.link)).toBe(false);
      expect.soft(await rt1.scoped(async tx => (await tx`select id from network.messages where opportunity_id='opp-video-restart' and id like 'reschedule:updated:%'`).length)).toBe(0);
    } finally {
      await svc1.close();
    }

    available = true;
    const svc2 = makeSvc();
    await svc2.start();
    try {
      const rt2 = svc2.runtimeFor("peon")!;
      await rt2.readState(() => {});
      await rt2.flushPendingWorkIntros();
      expect(updateCalls.some(c => c.method === "PATCH" && c.path === "/video/meetings/vid_orig")).toBe(true);
      const after = await rt2.readState(n => n.opps.get("opp-video-restart") as unknown as { workIntro?: { videoUrl?: string }; workIntroPendingUpdate?: unknown });
      expect(after?.workIntro?.videoUrl).toBe("https://meet.example.com/rescheduled-room-2");
      expect(after?.workIntroPendingUpdate).toBeUndefined();
      await rt2.deliver();
      const notices = await rt2.scoped(tx => tx<{ body: string; member_id: string; status: string }[]>`
        select msg.body,msg.member_id,o.status from network.messages msg join platform.outbound o on msg.id=o.id
        where msg.opportunity_id='opp-video-restart' and msg.id like 'reschedule:updated:%'`);
      expect(notices.map(r => r.member_id).sort()).toEqual([first, second].sort());
      for (const row of notices) {
        expect(row.status).toBe("sent");
        expect(row.body).toContain("https://meet.example.com/rescheduled-room-2");
        expect(row.body).not.toContain("old-room");
        const freshToken = /\/cal\/([\w.-]+)\.ics/.exec(row.body)?.[1];
        expect(freshToken).toBeDefined();
        const fresh = await svc2.renderCalendarIcs(freshToken!);
        expect(fresh.status).toBe(200);
        expect(await fresh.text()).toContain("https://meet.example.com/rescheduled-room-2");
      }
      expect((await svc2.renderCalendarIcs(originalToken)).status).toBe(404);
      expect(await rt2.readState(n => n.calendarEventFor("opp-video-restart", "other"))).toBeUndefined();
      expect(await rt2.readState(n => n.calendarEventFor("opp-video-restart", first)?.startMs)).toBe(changed);
      expect(sent.filter(text => text.includes("rescheduled-room-2"))).toHaveLength(2);
      expect(updateCalls).toHaveLength(3);
      expect(updateCalls[1]!.key).toBeTruthy();
      expect(updateCalls[2]!.key).toBe(updateCalls[1]!.key);
      expect(await rt2.scoped(tx => tx`select meet_url from network.work_intros where opportunity_id='opp-video-restart'`))
        .toEqual([{ meet_url: "https://meet.example.com/rescheduled-room-2" }]);
    } finally {
      await svc2.close();
      await stub.stop();
    }
  }, T);

  test("persisted video_create recovers the existing Daily room across restart and keeps the video URL", async () => {
    const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    const stub = await serveHttp({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async req => {
        const u = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        calls.push({ method: req.method, path: u.pathname, body });
        if (req.method === "POST" && u.pathname === "/rooms") {
          return Response.json(
            { error: "invalid-request-error", info: "Room ntwrk-opp-video-create-restart already exists" },
            { status: 400 },
          );
        }
        if (req.method === "POST" && u.pathname === "/rooms/ntwrk-opp-video-create-restart") {
          return Response.json({
            id: "drm-1",
            name: "ntwrk-opp-video-create-restart",
            url: "https://ntwrk.daily.co/ntwrk-opp-video-create-restart",
          });
        }
        return Response.json({ error: "not-found" }, { status: 404 });
      },
    });
    const base = `http://127.0.0.1:${stub.port}`;
    const clock = new SimClock(WED_14_NYC);
    const makeSvc = () => new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        VIDEO_MEETING_PROVIDER: "daily",
        VIDEO_MEETING_API_URL: `${base}/rooms`,
        VIDEO_MEETING_API_KEY: "daily_test_key",
      },
      networks: [{ id: "peon:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    const svc1 = makeSvc();
    await svc1.start();
    try {
      const rt1 = svc1.runtimeFor("peon")!;
      const c = await svc1.accounts.join(APPS.peon, { e164: "+12125550217", personId: null }, {
        firstName: "Rin", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      const m = await svc1.accounts.join(APPS.peon, { e164: "+12125550218", personId: null }, {
        firstName: "Sol", age: 35, homeCity: "nyc", consent: { sms: true, wording: APPS.peon.consent.text },
      });
      expect(c.ok && m.ok).toBe(true);
      if (!c.ok || !m.ok) return;
      await rt1.unitOfWork(n => {
        const opp = {
          id: "opp-video-create-restart",
          kind: "intro",
          participants: [c.membership.memberId, m.membership.memberId],
          alternates: [],
          objective: "Rescheduled interview",
          category: "professional",
          city: "nyc",
          window: { start: clock.now(), end: clock.now() + 7 * DAY },
          score: 0.9,
          components: { fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.9, timingFit: 0.9, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
          exploration: false,
          explanations: { [c.membership.memberId]: "fit", [m.membership.memberId]: "fit" },
          generator: "test",
          createdAt: clock.now(),
        };
        const net = n as unknown as {
          fromProposal(p: Record<string, unknown>, origin: string, now: number): void;
          dirty: boolean;
        };
        for (const id of opp.participants) {
          const member = (n as unknown as { members: Map<string, { stage: string; verified: boolean }> }).members.get(id)!;
          member.stage = "active";
          member.verified = true;
        }
        net.fromProposal(opp, "player", clock.now());
        approveWorkFixture(n, opp.id);
        for (const id of opp.participants) {
          n.opps.get(opp.id)!.contacted.add(id);
          n.opps.get(opp.id)!.status.set(id, "yes");
        }
        const savedOpp = n.opps.get("opp-video-create-restart") as unknown as Record<string, unknown>;
        savedOpp.stage = "scheduled";
        savedOpp.workIntro = {
          introId: opp.id, app: "peon", candidateOptIn: true, managerOptIn: true, followupDueAt: clock.now() + 9 * DAY,
          channel: "ScheduledVideo",
          candidateId: c.membership.memberId,
          managerId: m.membership.memberId,
          videoSlotAt: clock.now() + 48 * HOUR,
        };
        savedOpp.workIntroPending = {
          kind: "ScheduledVideo",
          candidateId: c.membership.memberId,
          managerId: m.membership.memberId,
          subject: "Rescheduled interview",
          videoSlotAt: clock.now() + 48 * HOUR,
        };
        net.dirty = true;
      });
    } finally {
      await svc1.close();
    }

    const svc2 = makeSvc();
    await svc2.start();
    try {
      const rt2 = svc2.runtimeFor("peon")!;
      await rt2.readState(() => {});
      await rt2.flushPendingWorkIntros();
      expect(calls.some(c => c.method === "POST" && c.path === "/rooms")).toBe(true);
      expect(calls.some(c => c.method === "POST" && c.path === "/rooms/ntwrk-opp-video-create-restart")).toBe(true);
      const after = await rt2.readState(n => n.opps.get("opp-video-create-restart") as unknown as { workIntro?: { channel?: string; videoUrl?: string }; workIntroPending?: unknown });
      expect(after?.workIntro?.channel).toBe("ScheduledVideo");
      expect(after?.workIntro?.videoUrl).toBe("https://ntwrk.daily.co/ntwrk-opp-video-create-restart");
      expect(after?.workIntroPending).toBeUndefined();
    } finally {
      await svc2.close();
      await stub.stop();
    }
  }, T);

  test("/webhooks/work-email verifies Resend Svix HMAC signatures and never falls back to API keys outside dev", async () => {
    const clock = new SimClock(WED_14_NYC);
    const rawSecret = Buffer.from("super-secret-svix-signing-key-32b").toString("base64");
    const whsec = `whsec_${rawSecret}`;
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_HASH_KEY: "test-hash-key-for-production-svix-test-32bytes",
        WORK_EMAIL_WEBHOOK_SECRET: whsec,
        WORK_EMAIL_API_KEY: "outbound-api-key-only",
      },
      networks: [{ id: "peon:nyc" }],
    });
    const svcNoSecret = new NetworkService({
      url: dbUrl,
      clock,
      env: {
        PLATFORM_HASH_KEY: "test-hash-key-for-production-svix-test-32bytes",
        WORK_EMAIL_API_KEY: "outbound-api-key-only",
        RESEND_API_KEY: "re_outbound_only",
      },
      networks: [{ id: "peon:nyc" }],
    });
    try {
      await svc.start();
      await svcNoSecret.start();

      // Outside dev, missing WORK_EMAIL_WEBHOOK_SECRET MUST fail closed (503) even when API keys exist.
      const noSecretRes = await svcNoSecret.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer outbound-api-key-only" },
        body: JSON.stringify({ type: "email.bounced", data: { opportunityId: "opp-x" } }),
      }));
      expect(noSecretRes.status).toBe(503);

      // Plain Bearer with whsec_ secret is rejected (Svix HMAC headers required).
      const bearerRes = await svc.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${whsec}` },
        body: JSON.stringify({ type: "email.bounced", data: { opportunityId: "opp-x" } }),
      }));
      expect(bearerRes.status).toBe(401);

      const payloadStr = JSON.stringify({
        type: "email.bounced",
        data: { tags: [{ name: "opportunity_id", value: "opp-svix-1" }], reason: "hard_bounce" },
      });
      const svixId = "msg_svix_1";
      const svixTs = String(Math.floor(clock.now() / 1000));
      const sig = createHmac("sha256", Buffer.from(rawSecret, "base64"))
        .update(`${svixId}.${svixTs}.${payloadStr}`, "utf8")
        .digest("base64");

      const validRes = await svc.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": svixId,
          "svix-timestamp": svixTs,
          "svix-signature": `v1,${sig}`,
        },
        body: payloadStr,
      }));
      expect(validRes.status).toBe(200);

      // Stale Svix timestamp (> 5 min) fails closed with 401.
      const staleTs = String(Math.floor(clock.now() / 1000) - 600);
      const staleSig = createHmac("sha256", Buffer.from(rawSecret, "base64"))
        .update(`${svixId}.${staleTs}.${payloadStr}`, "utf8")
        .digest("base64");
      const staleRes = await svc.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": svixId,
          "svix-timestamp": staleTs,
          "svix-signature": `v1,${staleSig}`,
        },
        body: payloadStr,
      }));
      expect(staleRes.status).toBe(401);
    } finally {
      await svc.close();
      await svcNoSecret.close();
    }
  }, T);
});
