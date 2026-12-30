import { describe, expect, it } from "vitest";
import { SimClock, type MemberId } from "@thenetwork/core";
import {
  parseWorkEmailWebhookEvent,
  videoMeetingTransportFromEnv,
  workEmailTransportFromEnv,
} from "../service/work-comms.ts";

describe("work-comms hardening", () => {
  it("rejects invalid/header-injected emails, subjects, and WORK_EMAIL_FROM before fetch", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 5, 18, 0, 0));
    let called = 0;
    const fakeFetch: typeof fetch = async () => {
      called++;
      return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
    };

    expect(
      workEmailTransportFromEnv(
        { RESEND_API_KEY: "re_test", WORK_EMAIL_FROM: "intros@peon.biz\r\nBcc: evil@x.test" },
        clock,
        fakeFetch,
      ),
    ).toBeUndefined();

    const transport = workEmailTransportFromEnv({ RESEND_API_KEY: "re_test" }, clock, fakeFetch)!;

    const badEmail = await transport.send({
      oppId: "opp-1",
      app: "career",
      candidateId: "m1" as MemberId,
      managerId: "m2" as MemberId,
      candidateEmail: "not-an-email",
      managerEmail: "mgr@example.com",
      subject: "Intro",
      at: clock.now(),
    });
    expect(badEmail).toEqual({ ok: false, error: "invalid_email" });

    const badSubj = await transport.send({
      oppId: "opp-1",
      app: "career",
      candidateId: "m1" as MemberId,
      managerId: "m2" as MemberId,
      candidateEmail: "cand@example.com",
      managerEmail: "mgr@example.com",
      subject: "Intro\r\nBcc: x@y.com",
      at: clock.now(),
    });
    expect(badSubj).toEqual({ ok: false, error: "invalid_subject" });
    expect(called).toBe(0);

    // Non-object JSON response ("null") does not throw TypeError
    const nullJson = await transport.send({
      oppId: "opp-2",
      app: "career",
      candidateId: "m1" as MemberId,
      managerId: "m2" as MemberId,
      candidateEmail: "cand@example.com",
      managerEmail: "mgr@example.com",
      subject: "Intro",
      at: clock.now(),
    });
    expect(nullJson.ok).toBe(true);
    expect(called).toBe(1);
  });

  it("rejects non-finite/non-positive startAt and sanitizes non-finite durationMinutes in video meetings", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 5, 18, 0, 0));
    const bodies: unknown[] = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({ name: "ntwrk-opp-1", url: "https://meet.daily.co/ntwrk-opp-1" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const transport = videoMeetingTransportFromEnv({ DAILY_API_KEY: "daily_test" }, clock, fakeFetch)!;
    const badStart = await transport.create({
      oppId: "opp-1",
      app: "career",
      candidateId: "m1" as MemberId,
      managerId: "m2" as MemberId,
      startAt: Number.NaN,
      title: "Intro call",
    });
    expect(badStart).toEqual({ ok: false, error: "invalid_start_time" });
    expect(bodies.length).toBe(0);

    const startAt = Date.UTC(2026, 10, 10, 18, 0, 0);
    const okCreate = await transport.create({
      oppId: "opp-1",
      app: "career",
      candidateId: "m1" as MemberId,
      managerId: "m2" as MemberId,
      startAt,
      durationMinutes: Number.NaN,
      title: "Intro call",
    });
    expect(okCreate.ok).toBe(true);
    const firstBody = bodies[0] as { properties?: { nbf?: number; exp?: number } };
    expect(Number.isFinite(firstBody.properties?.nbf)).toBe(true);
    expect(Number.isFinite(firstBody.properties?.exp)).toBe(true);
    expect(firstBody.properties!.exp! - Math.floor(startAt / 1000)).toBe(30 * 60 + 1800);

    const badUpdate = await transport.update!({
      oppId: "opp-1",
      meetingId: "ntwrk-opp-1",
      startAt: 0,
      title: "Rescheduled",
    });
    expect(badUpdate).toEqual({ ok: false, error: "invalid_start_time" });
  });

  it("ignores identifier-less soft bounce webhook payloads", () => {
    expect(parseWorkEmailWebhookEvent({ type: "email.soft_bounced" })).toBeUndefined();
    const valid = parseWorkEmailWebhookEvent({
      type: "email.soft_bounced",
      data: { to: ["cand@example.com"], reason: "mailbox full" },
    });
    expect(valid?.kind).toBe("soft_bounce");
    expect(valid?.email).toBe("cand@example.com");
  });
});
