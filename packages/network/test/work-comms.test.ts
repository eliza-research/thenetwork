import { describe, expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import {
  dailyRoomName,
  parseWorkEmailWebhookEvent,
  videoMeetingTransportFromEnv,
  workEmailTransportFromEnv,
} from "../service/work-comms.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { readLumaGuest } from "../service/luma-guest.ts";

const START_MS = Date.UTC(2026, 10, 18, 19, 0, 0);

describe("work-comms transports", () => {
  test("Resend email sends to=[candidate], cc=[manager], deduplicates same email, strips non-Resend body fields, and keeps idempotency-key header", async () => {
    const clock = new SimClock(START_MS);
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, headers, body });
      return new Response(JSON.stringify({ id: "re_123" }), { status: 200 });
    };

    const transport = workEmailTransportFromEnv(
      { PLATFORM_ENV: "production", RESEND_API_KEY: "re_live_key" },
      clock,
      mockFetch,
    )!;
    expect(transport).toBeDefined();

    const sent = await transport.send({
      oppId: "opp-resend-1",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      candidateEmail: "cand@example.com",
      managerEmail: "mgr@example.com",
      subject: "Staff Engineer intro",
      at: START_MS,
    });
    expect(sent).toEqual({ ok: true, id: "re_123", sentAt: START_MS });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect(calls[0]!.headers["idempotency-key"]).toBe("work-email:career:opp-resend-1");
    expect(calls[0]!.headers.authorization).toBe("Bearer re_live_key");
    expect(calls[0]!.body).toMatchObject({
      from: "intros@peon.biz",
      to: ["cand@example.com"],
      cc: ["mgr@example.com"],
      subject: "Staff Engineer intro",
      tags: [
        { name: "opportunity_id", value: "opp-resend-1" },
        { name: "app", value: "career" },
      ],
    });
    expect(calls[0]!.body).not.toHaveProperty("opportunityId");
    expect(calls[0]!.body).not.toHaveProperty("idempotencyKey");

    // Same email for candidate and manager omits cc instead of duplicating the address.
    const same = await transport.send({
      oppId: "opp-resend-same",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      candidateEmail: "same@example.com",
      managerEmail: "SAME@example.com",
      subject: "Self check",
      at: START_MS,
    });
    expect(same.ok).toBe(true);
    expect(calls[1]!.body.to).toEqual(["same@example.com"]);
    expect(calls[1]!.body.cc).toBeUndefined();
  });

  test.each([
    ["peon.nw-1-7", "peon"],
    ["peon.sf.nw-1-7", "peon"],
    ["career.nw-1-7", "career"],
    ["career.peon.nw-1-7", "career"],
  ])("a recovered introduction keeps its provider keys and app tag for %s", async (oppId, app) => {
    const clock = new SimClock(START_MS);
    const requests: { key: string | null; body: unknown }[] = [];
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async request => {
        requests.push({ key: request.headers.get("idempotency-key"), body: await request.json() });
        return Response.json({ id: "meeting", joinUrl: "https://meet.example.com/meeting" });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const env = {
        PLATFORM_ENV: "dev",
        WORK_EMAIL_API_URL: url,
        WORK_EMAIL_API_KEY: "test",
        VIDEO_MEETING_API_URL: url,
        VIDEO_MEETING_API_KEY: "test",
      };
      const intro = { oppId, app: "career", candidateId: "cand", managerId: "mgr" } as const;
      const email = await workEmailTransportFromEnv(env, clock)!.send({
        ...intro, candidateEmail: "cand@example.com", managerEmail: "mgr@example.com", subject: "Intro", at: START_MS,
      });
      const video = await videoMeetingTransportFromEnv(env, clock)!.create({
        ...intro, startAt: START_MS, title: "Interview",
      });
      expect(email.ok && video.ok).toBe(true);
      const emailKey = `work-email:${app}:${oppId}`;
      const videoKey = `work-video:${app}:${oppId}:${START_MS}`;
      expect(requests).toMatchObject([
        { key: emailKey, body: { idempotencyKey: emailKey, tags: expect.arrayContaining([{ name: "app", value: app }]) } },
        { key: videoKey, body: { idempotencyKey: videoKey } },
      ]);
    } finally {
      await server.stop();
    }
  });

  test("Custom email endpoint preserves opportunityId and idempotencyKey in body", async () => {
    const clock = new SimClock(START_MS);
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body });
      return new Response(JSON.stringify({ id: "em_custom_1" }), { status: 200 });
    };

    const transport = workEmailTransportFromEnv(
      {
        PLATFORM_ENV: "dev",
        WORK_EMAIL_API_URL: "http://127.0.0.1:4100/work-email",
        WORK_EMAIL_API_KEY: "custom-key",
      },
      clock,
      mockFetch,
    )!;
    const sent = await transport.send({
      oppId: "opp-custom-1",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      candidateEmail: "cand@example.com",
      managerEmail: "mgr@example.com",
      subject: "Backend Engineer intro",
      at: START_MS,
    });
    expect(sent.ok).toBe(true);
    expect(calls[0]!.url).toBe("http://127.0.0.1:4100/work-email/send");
    expect(calls[0]!.body.to).toEqual(["cand@example.com"]);
    expect(calls[0]!.body.cc).toEqual(["mgr@example.com"]);
    expect(calls[0]!.body.opportunityId).toBe("opp-custom-1");
    expect(calls[0]!.body.idempotencyKey).toBe("work-email:career:opp-custom-1");
  });

  test("Daily.co video transport defaults to api.daily.co/v1/rooms when VIDEO_MEETING_API_URL is unset and DAILY_API_KEY is set", async () => {
    const clock = new SimClock(START_MS);
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, method: init?.method ?? "GET", headers, body });
      if (url.endsWith("/v1/meeting-tokens")) {
        return new Response(JSON.stringify({ token: "daily_jwt_tok_1" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ name: "ntwrk-opp-daily-1", url: "https://ntwrk.daily.co/ntwrk-opp-daily-1" }),
        { status: 200 },
      );
    };

    const transport = videoMeetingTransportFromEnv(
      { PLATFORM_ENV: "production", DAILY_API_KEY: "daily_live_key" },
      clock,
      mockFetch,
    )!;
    expect(transport).toBeDefined();

    const startAt = START_MS + 2 * HOUR;
    const startSec = Math.floor(startAt / 1000);
    const created = await transport.create({
      oppId: "opp:daily/1",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      startAt,
      durationMinutes: 45,
      title: "Staff Engineer chat",
    });
    expect(created).toEqual({
      ok: true,
      id: "ntwrk-opp-daily-1",
      url: "https://ntwrk.daily.co/ntwrk-opp-daily-1?t=daily_jwt_tok_1",
    });
    expect(calls[0]!.url).toBe("https://api.daily.co/v1/rooms");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.authorization).toBe("Bearer daily_live_key");
    expect(calls[0]!.body).toEqual({
      name: "ntwrk-opp-daily-1",
      privacy: "private",
      properties: {
        nbf: startSec - 600,
        exp: startSec + 45 * 60 + 1800,
      },
    });
    expect(calls[1]!.url).toBe("https://api.daily.co/v1/meeting-tokens");
    expect(calls[1]!.body).toEqual({
      properties: {
        room_name: "ntwrk-opp-daily-1",
        nbf: startSec - 600,
        exp: startSec + 45 * 60 + 1800,
        eject_at_token_exp: true,
      },
    });

    const newStart = START_MS + 4 * HOUR;
    const newStartSec = Math.floor(newStart / 1000);
    const updated = await transport.update!({
      oppId: "opp:daily/1",
      meetingId: "ntwrk-opp-daily-1",
      startAt: newStart,
      durationMinutes: 30,
      title: "Staff Engineer chat",
    });
    expect(updated.ok).toBe(true);
    expect(calls[2]!.url).toBe("https://api.daily.co/v1/rooms/ntwrk-opp-daily-1");
    expect(calls[2]!.method).toBe("POST");
    expect(calls[2]!.body).toEqual({
      properties: {
        nbf: newStartSec - 600,
        exp: newStartSec + 30 * 60 + 1800,
      },
    });
  });

  test("Custom VIDEO_MEETING_API_URL preserves /meetings POST create and PATCH update schema", async () => {
    const clock = new SimClock(START_MS);
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, method: init?.method ?? "GET", body });
      return new Response(
        JSON.stringify({ id: "mtg-42", joinUrl: "https://meet.example.com/mtg-42" }),
        { status: 200 },
      );
    };

    const transport = videoMeetingTransportFromEnv(
      {
        PLATFORM_ENV: "dev",
        VIDEO_MEETING_API_URL: "http://127.0.0.1:4100/video",
        VIDEO_MEETING_API_KEY: "custom-video-key",
      },
      clock,
      mockFetch,
    )!;
    const startAt = START_MS + 2 * HOUR;
    const created = await transport.create({
      oppId: "opp-custom-vid",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      startAt,
      durationMinutes: 30,
      title: "Systems interview",
    });
    expect(created).toEqual({ ok: true, id: "mtg-42", url: "https://meet.example.com/mtg-42" });
    expect(calls[0]!.url).toBe("http://127.0.0.1:4100/video/meetings");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toEqual({
      title: "Systems interview",
      startAt,
      durationMinutes: 30,
      opportunityId: "opp-custom-vid",
      idempotencyKey: `work-video:career:opp-custom-vid:${startAt}`,
    });

    const nextStart = START_MS + 5 * HOUR;
    const updated = await transport.update!({
      oppId: "opp-custom-vid",
      meetingId: "mtg-42",
      startAt: nextStart,
      durationMinutes: 45,
      title: "Systems interview (moved)",
    });
    expect(updated.ok).toBe(true);
    expect(calls[1]!.url).toBe("http://127.0.0.1:4100/video/meetings/mtg-42");
    expect(calls[1]!.method).toBe("PATCH");
    expect(calls[1]!.body).toEqual({
      title: "Systems interview (moved)",
      startAt: nextStart,
      durationMinutes: 45,
      opportunityId: "opp-custom-vid",
    });
  });

  test("Daily.co video create recovers the existing room when a restart re-dispatches the same intro", async () => {
    const clock = new SimClock(START_MS);
    const rooms = new Map<string, { name: string; url: string; properties: Record<string, unknown> }>();
    let refreshCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const roomMatch = /^https:\/\/api\.daily\.co\/v1\/rooms\/([^/]+)$/.exec(url);
      if (method === "POST" && url === "https://api.daily.co/v1/rooms") {
        const name = String(body.name);
        if (name === "ntwrk-opp-other-400") {
          return new Response(
            JSON.stringify({ error: "invalid-request-error", info: "exp must be in the future" }),
            { status: 400 },
          );
        }
        if (rooms.has(name)) {
          return new Response(
            JSON.stringify({ error: "invalid-request-error", info: `Room ${name} already exists` }),
            { status: 400 },
          );
        }
        const room = {
          name,
          url: `https://ntwrk.daily.co/${name}`,
          properties: (body.properties as Record<string, unknown>) ?? {},
        };
        rooms.set(name, room);
        return new Response(JSON.stringify({ id: "drm-1", name: room.name, url: room.url }), { status: 200 });
      }
      if (roomMatch && method === "POST") {
        refreshCalls++;
        const room = rooms.get(decodeURIComponent(roomMatch[1]!));
        if (!room) return new Response(JSON.stringify({ error: "not-found" }), { status: 404 });
        room.properties = { ...room.properties, ...((body.properties as Record<string, unknown>) ?? {}) };
        return new Response(JSON.stringify({ id: "drm-1", name: room.name, url: room.url }), { status: 200 });
      }
      if (roomMatch && method === "GET") {
        const room = rooms.get(decodeURIComponent(roomMatch[1]!));
        if (!room) return new Response(JSON.stringify({ error: "not-found" }), { status: 404 });
        return new Response(JSON.stringify({ id: "drm-1", name: room.name, url: room.url }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "unknown" }), { status: 404 });
    };

    const transport = videoMeetingTransportFromEnv(
      { PLATFORM_ENV: "production", DAILY_API_KEY: "daily_live_key" },
      clock,
      mockFetch,
    )!;

    const startAt = START_MS + 2 * HOUR;
    const first = await transport.create({
      oppId: "opp-restart-1",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      startAt,
      durationMinutes: 30,
      title: "Staff Engineer chat",
    });
    expect(first).toEqual({
      ok: true,
      id: "ntwrk-opp-restart-1",
      url: "https://ntwrk.daily.co/ntwrk-opp-restart-1",
    });

    const recovered = await transport.create({
      oppId: "opp-restart-1",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      startAt,
      durationMinutes: 30,
      title: "Staff Engineer chat",
    });
    expect(recovered).toEqual({
      ok: true,
      id: "ntwrk-opp-restart-1",
      url: "https://ntwrk.daily.co/ntwrk-opp-restart-1",
    });
    const startSec = Math.floor(startAt / 1000);
    expect(rooms.get("ntwrk-opp-restart-1")!.properties).toEqual({
      nbf: startSec - 600,
      exp: startSec + 30 * 60 + 1800,
    });

    const laterStartAt = startAt + HOUR;
    const recoveredLater = await transport.create({
      oppId: "opp-restart-1",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      startAt: laterStartAt,
      durationMinutes: 30,
      title: "Staff Engineer chat",
    });
    expect(recoveredLater).toEqual({
      ok: true,
      id: "ntwrk-opp-restart-1",
      url: "https://ntwrk.daily.co/ntwrk-opp-restart-1",
    });
    const laterStartSec = Math.floor(laterStartAt / 1000);
    expect(rooms.get("ntwrk-opp-restart-1")!.properties).toEqual({
      nbf: laterStartSec - 600,
      exp: laterStartSec + 30 * 60 + 1800,
    });

    const refreshBefore = refreshCalls;
    const other = await transport.create({
      oppId: "opp-other-400",
      app: "career",
      candidateId: "cand_1",
      managerId: "mgr_1",
      startAt,
      durationMinutes: 30,
      title: "Staff Engineer chat",
    });
    expect(other).toEqual({ ok: false, error: "http_400" });
    expect(refreshCalls).toBe(refreshBefore);
  });

  test("Resend sends User-Agent, dailyRoomName clamps <= 41 chars, parseWorkEmailWebhookEvent reads data.to[0] + nested data.bounce + delivery_delayed, and readLumaGuest unwraps { guest }", async () => {
    const clock = new SimClock(START_MS);
    let sentHeaders: Record<string, string> = {};
    const emailTransport = workEmailTransportFromEnv(
      { PLATFORM_ENV: "production", RESEND_API_KEY: "re_live_ua" },
      clock,
      async (_input, init) => {
        sentHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return Response.json({ id: "re_msg_1" });
      },
    )!;
    const sent = await emailTransport.send({
      oppId: "opp-ua-1",
      app: "career",
      candidateId: "c1",
      managerId: "m1",
      candidateEmail: "cand@example.com",
      managerEmail: "mgr@example.com",
      subject: "Intro",
      at: START_MS,
    });
    expect(sent.ok).toBe(true);
    expect(sentHeaders["user-agent"]).toBeTruthy();

    // Daily room name clamping <= 41 chars (deterministic, collision-resistant)
    const longNameA = dailyRoomName("opp:career:very-long-opportunity-identifier-that-exceeds-forty-one-characters-a");
    const longNameB = dailyRoomName("opp:career:very-long-opportunity-identifier-that-exceeds-forty-one-characters-b");
    expect(longNameA.length).toBeLessThanOrEqual(41);
    expect(longNameB.length).toBeLessThanOrEqual(41);
    expect(longNameA).not.toBe(longNameB);
    expect(longNameA).toMatch(/^[A-Za-z0-9_-]{1,41}$/);

    // Resend email.bounced with data.from = intros@peon.biz and nested data.bounce
    const hardBounce = parseWorkEmailWebhookEvent({
      type: "email.bounced",
      data: {
        email_id: "re_hard_1",
        from: "intros@peon.biz",
        to: ["bounced-cand@example.com"],
        bounce: { type: "Permanent", subType: "NoEmail", message: "550 5.1.1 User unknown" },
        tags: { opportunity_id: "opp-1" },
      },
    });
    expect(hardBounce).toMatchObject({
      kind: "hard_bounce",
      email: "bounced-cand@example.com",
      oppId: "opp-1",
      reason: "550 5.1.1 User unknown",
    });

    const transientBounce = parseWorkEmailWebhookEvent({
      type: "email.bounced",
      data: {
        email_id: "re_soft_1",
        from: "intros@peon.biz",
        to: ["full-box@example.com"],
        bounce: { type: "Transient", subType: "MailboxFull", message: "Mailbox full" },
      },
    });
    expect(transientBounce).toMatchObject({
      kind: "soft_bounce",
      email: "full-box@example.com",
      reason: "Mailbox full",
    });

    const delayed = parseWorkEmailWebhookEvent({
      type: "email.delivery_delayed",
      data: {
        email_id: "re_delay_1",
        from: "intros@peon.biz",
        to: ["delayed@example.com"],
      },
    });
    expect(delayed).toMatchObject({
      kind: "soft_bounce",
      email: "delayed@example.com",
    });

    const complaint = parseWorkEmailWebhookEvent({
      type: "email.complained",
      data: {
        email_id: "re_comp_1",
        from: "intros@peon.biz",
        to: ["complainer@example.com"],
      },
    });
    expect(complaint).toMatchObject({
      kind: "stop",
      email: "complainer@example.com",
    });

    // readLumaGuest unwraps official { guest: { ... } } envelope
    const guestRes = await readLumaGuest({
      eventId: "evt_123",
      guestId: "gst_456",
      apiKey: "luma_key_1",
      nowMs: START_MS,
      fetchImpl: async () => Response.json({
        guest: {
          id: "gst_456",
          approval_status: "pending_approval",
          phone_number: "+12125550142",
          user_first_name: "Maya",
          registration_answers: [
            { question_id: "adult_18_plus", question_type: "text", value: "Yes" },
          ],
        },
      }),
    });
    expect(guestRes.kind).toBe("guest");
    if (guestRes.kind === "guest") {
      expect(guestRes.status).toBe("pending_approval");
      expect(guestRes.phone).toBe("+12125550142");
    }
  });

  test("parseWorkEmailWebhookEvent evaluates explicit stop/complaint/unsubscribe and unquoted opt-out before OOO, and ignores quoted lines for OOO", () => {
    // Explicit complaint with OOO subject and Auto-Submitted header must still return "stop".
    expect(parseWorkEmailWebhookEvent({
      type: "email.complained",
      data: {
        email_id: "re_comp_ooo",
        from: "intros@peon.biz",
        to: ["alex@example.com"],
        subject: "Re: Out of office — Staff Engineer intro",
        headers: { "Auto-Submitted": "auto-generated" },
      },
    })).toMatchObject({ kind: "stop", email: "alex@example.com" });

    // Explicit unsubscribe with Auto-Submitted header must still return "stop".
    expect(parseWorkEmailWebhookEvent({
      type: "email.unsubscribed",
      data: {
        email_id: "re_unsub_ooo",
        from: "intros@peon.biz",
        to: ["sam@example.com"],
        headers: { "auto-submitted": "auto-replied" },
      },
    })).toMatchObject({ kind: "stop", email: "sam@example.com" });

    // Explicit stop event with automatic reply subject must still return "stop".
    expect(parseWorkEmailWebhookEvent({
      type: "stop",
      data: {
        from: "jordan@example.com",
        subject: "Automatic reply: away from the office",
      },
    })).toMatchObject({ kind: "stop", email: "jordan@example.com" });

    // Inbound reply combining vacation/OOO phrasing with an opt-out must return "stop".
    expect(parseWorkEmailWebhookEvent({
      type: "email.replied",
      data: {
        from: "taylor@example.com",
        subject: "Re: Intro",
        text: "I am on vacation right now — please stop emailing me.",
      },
    })).toMatchObject({ kind: "stop", email: "taylor@example.com" });

    // Inbound opt-out above a quoted OOO message must return "stop".
    expect(parseWorkEmailWebhookEvent({
      type: "email.replied",
      data: {
        from: "casey@example.com",
        subject: "Re: Out of office: intro",
        text: "STOP. Please unsubscribe me.\n\n> I am out of the office until Monday.",
      },
    })).toMatchObject({ kind: "stop", email: "casey@example.com" });

    // Normal reply quoting a prior OOO line (and quoted opt-out footer) must stay "reply".
    expect(parseWorkEmailWebhookEvent({
      type: "email.replied",
      data: {
        from: "riley@example.com",
        subject: "Re: Staff Engineer intro",
        text: "Sounds great, let's chat Thursday at 3pm!\n\n> I was out of office last week.\n> Reply STOP to unsubscribe.",
      },
    })).toMatchObject({ kind: "reply", email: "riley@example.com" });

    // Genuine OOO auto-reply without opt-out still classifies as "ooo".
    expect(parseWorkEmailWebhookEvent({
      type: "email.replied",
      data: {
        from: "morgan@example.com",
        subject: "Automatic reply: Staff Engineer intro",
        headers: { "Auto-Submitted": "auto-replied" },
        text: "I am out of the office until Monday with limited access to email.",
      },
    })).toMatchObject({ kind: "ooo", email: "morgan@example.com" });
  });
});
