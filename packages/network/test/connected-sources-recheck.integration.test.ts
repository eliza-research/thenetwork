import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { HOUR, MINUTE, publicAppId, SimClock, type AppId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("connected source scan rechecks consent and age (spec/profileSuggestionSource.md)", () => {
  const secret = "synthetic-unified-ux-sources-secret-2026-test";
  const clock = new SimClock(Date.UTC(2026, 11, 1, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;
  const googleCloudCalls: Array<{ url: string; method: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  let googleScanBehavior: "initial" | "new_item" | "empty" | "error_503" = "initial";
  const callbackConnId = "11111111-2222-4333-8444-555555555555";
  let duringScan: (() => Promise<void>) | undefined;
  const otpCodes = new Map<string, string>();
  const fakeOtp: OtpProvider = {
    name: "fake",
    async send(e164) {
      const code = "654321";
      otpCodes.set(e164, code);
      return { code };
    },
  };

  const sendTurn = async (from: string, text: string, app?: AppId) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      messageId: `uux-${++seq}`,
      from,
      text,
      channel: "blooio",
      to: null,
      transport: "imessage",
      receivedAt: clock.now(),
      ...(app ? { app: publicAppId(app) } : {}),
    };
    const body = JSON.stringify(input);
    const auth = await svcSign(secret, {
      method: "POST",
      path: TURN_PATH,
      id: input.messageId,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    const res = await service.fetch(new Request(`http://localhost${TURN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body,
    }));
    expect(res.status).toBe(200);
    return res.json() as Promise<{ outcome: string; reason?: string; app?: string; replies?: string[] }>;
  };

  beforeAll(async () => {
    url = await migratedDb("connected_sources_recheck");
    sql = new SQL(url);
    const fakeCloudFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      const rawBody = init?.body ? String(init.body) : "";
      const parsedBody = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {};
      const reqHeaders = new Headers(init?.headers);
      const flatHeaders: Record<string, string> = {};
      reqHeaders.forEach((v, k) => { flatHeaders[k] = v; });
      googleCloudCalls.push({ url: target, method: init?.method ?? "GET", body: parsedBody, headers: flatHeaders });
      if (target.endsWith("/api/internal/network/google/connect/initiate")) {
        return Response.json({
          ok: true,
          authUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-state-1",
          url: "https://accounts.google.com/o/oauth2/v2/auth?state=test-state-1",
          connectionId: callbackConnId,
          state: "test-state-1",
        });
      }
      if (target.endsWith("/api/internal/network/profile-review-source")) {
        const verified = await svcVerify(secret, {
          method: "POST",
          path: "/api/internal/network/profile-review-source",
          headers: reqHeaders,
          body: rawBody,
          nowS: Math.floor(clock.now() / 1000),
        });
        if (!verified.ok) {
          return Response.json({ error: verified.reason }, { status: 401 });
        }
        if (googleScanBehavior === "error_503") {
          return Response.json({ error: "source_unavailable" }, { status: 503 });
        }
        if (duringScan) { const f = duringScan; duringScan = undefined; await f(); }
        const nowMs = clock.now();
        const connId = typeof parsedBody.connectionId === "string" ? parsedBody.connectionId : callbackConnId;
        const suggestions = googleScanBehavior === "empty"
          ? []
          : googleScanBehavior === "new_item"
            ? [{
                connectionId: connId,
                source: "gmail",
                observedAt: nowMs - HOUR,
                kind: "interest",
                value: "Attends indie film screenings on weekends",
                tags: ["film", "indie_cinema"],
                confidence: 0.85,
                scope: "matchable",
              }]
            : [
                {
                  connectionId: connId,
                  source: "google_calendar",
                  observedAt: nowMs - 2 * HOUR,
                  kind: "interest",
                  value: "Weekly Wednesday evening ceramics class",
                  tags: ["ceramics"],
                  confidence: 0.9,
                  scope: "matchable",
                },
                {
                  connectionId: connId,
                  source: "gmail",
                  observedAt: nowMs - 4 * HOUR,
                  kind: "availability_pattern",
                  value: "Usually free on weekday evenings after 7pm",
                  tags: ["weekday_evenings"],
                  confidence: 0.82,
                  scope: "agent_private",
                },
              ];
        const responsePayload = {
          version: 1 as const,
          purpose: "network-profile-learning-scan-v1" as const,
          requestSha256: createHash("sha256").update(rawBody).digest("hex"),
          requestNonce: String(parsedBody.requestNonce),
          userId: "cloud-user-1",
          organizationId: "cloud-org-1",
          personId: String(parsedBody.personId),
          app: String(parsedBody.app),
          chatId: "shared-agent-chat-1",
          connectionId: connId,
          issuedAt: nowMs,
          expiresAt: nowMs + 60_000,
          proposal: {
            windowStart: Number(parsedBody.windowStart),
            windowEnd: Number(parsedBody.windowEnd),
            timezone: String(parsedBody.timezone),
            expiresAt: nowMs + 86_400_000,
            retainOnDisconnect: Boolean(parsedBody.retainOnDisconnect),
            allowedKinds: parsedBody.allowedKinds,
            suggestions,
          },
        };
        const resBody = JSON.stringify(responsePayload);
        const resSig = await svcSign(secret, {
          method: "POST",
          path: "/api/internal/network/profile-review-source",
          id: `${verified.id}:proof`,
          body: resBody,
          nowS: Math.floor(nowMs / 1000),
        });
        return new Response(resBody, {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", ...resSig },
        });
      }
      if (target.endsWith("/api/internal/network/google/connect/disconnect")) {
        return Response.json({ ok: true });
      }
      return Response.json({ ok: false }, { status: 404 });
    }) as typeof fetch;

    service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      connectedSourcesFetch: fakeCloudFetch,
      calendarFreeBusyFetch: (async () => Response.json({ busy: [] })) as typeof fetch,
      publicApi: {
        otp: fakeOtp,
        minStartMs: 0,
        minVerifyMs: 0,
      },
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://api-staging.eliza.app",
        NETWORK_ROUTE_POLICY: "eliza",
        NETWORK_CALENDAR_FREE_BUSY_ORIGIN: "https://api-staging.eliza.app",
        NETWORK_CALENDAR_FREE_BUSY_SECRET: "synthetic-calendar-free-busy-secret-2026",
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
        { id: "career:nyc", matchingEnabled: true },
      ],
      devMatching: ["ntwrk:nyc", "friendship:nyc"],
    });
    await service.start();
  });

  afterAll(async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  });


  const host = "ntwrk.party";
  const apiReq = (method: "GET" | "POST" | "DELETE", path: string, cookie?: string, body?: Record<string, unknown>) =>
    service.publicApi.fetch(new Request(`https://${host}${path}`, { method,
      headers: { host, origin: `https://${host}`, ...(method === "POST" ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) })) as Promise<Response>;

  async function connected(phone: string, scan: typeof googleScanBehavior) {
    clock.advance(MINUTE);
    await apiReq("POST", "/api/auth/otp/start", undefined, { phone });
    const v = await apiReq("POST", "/api/auth/otp/verify", undefined, { phone, code: "654321" });
    const sid = v.headers.getSetCookie()[0]!.split(";")[0]!;
    expect((await apiReq("POST", "/api/join", sid, { firstName: "Devon", birthdate: "1992-04-10", homeCity: "nyc", consent: { sms: true, wording: APPS.ntwrk.consent.text } })).status).toBe(200);
    const started = await (await apiReq("POST", "/api/sources/google/start", sid)).json() as { source: { id: string } };
    googleScanBehavior = scan;
    const done = await (await apiReq("POST", "/api/sources/google/complete", sid, { connectionId: callbackConnId })).json() as { status: string; batchId: string | null };
    expect(done.status).toBe("connected");
    const person = (await service.accounts.personFor(phone))!;
    const member = (await service.people.getMembership(person.id, "ntwrk"))!.memberId;
    return { phone, sid, sourceId: started.source.id, person, member, batchId: done.batchId };
  }
  const stored = async (personId: string) => (await sql`select status, revoked_at, sync_mode from platform.connected_sources where person_id=${personId}::uuid`)[0];
  const batches = (personId: string) => sql.begin(async tx => {
    await tx`select set_config('app.app_id','ntwrk',true)`;
    return (await tx`select count(*)::int as n from platform.profile_suggestion_batches b join platform.profile_suggestions s on s.batch_id=b.id where b.person_id=${personId}::uuid and s.status='proposed'`)[0]!.n as number;
  });

  test("control: a disconnect with no scan in flight stays disconnected", async () => {
    await sql`delete from platform.connected_sources`;
    const m = await connected("+12125550170", "initial");
    expect((await apiReq("DELETE", `/api/sources/${m.sourceId}`, m.sid)).status).toBe(200);
    expect((await stored(m.person.id))!.status).toBe("revoked");
  });

  test("a disconnect during a scan stays disconnected", async () => {
    await sql`delete from platform.connected_sources`;
    const m = await connected("+12125550171", "empty");
    clock.advance(25 * HOUR);
    googleScanBehavior = "initial";
    let del = 0;
    duringScan = async () => { del = (await apiReq("DELETE", `/api/sources/${m.sourceId}`, m.sid)).status; };
    await service.connectedSources.refreshDueContinuousGoogleSources();
    const row = await stored(m.person.id), pending = await batches(m.person.id);
    const seen = await (await apiReq("GET", "/api/sources", m.sid)).json() as { sources: { status: string }[] };
    expect(seen.sources).toEqual([]);
    clock.advance(25 * HOUR);
    googleScanBehavior = "new_item";
    const next = await service.connectedSources.refreshDueContinuousGoogleSources();
    expect(del).toBe(200);
    expect(row!.status).toBe("revoked");
    expect(pending).toBe(0);
    expect(next.staged).toBe(0);
    expect((await stored(m.person.id))!.status).toBe("revoked");
    await sql`delete from platform.connected_sources`;
  });

  test("STOP during a scan saves no batch", async () => {
    await sql`delete from platform.connected_sources`;
    const m = await connected("+12125550172", "empty");
    clock.advance(25 * HOUR);
    googleScanBehavior = "initial";
    duringScan = async () => { await sendTurn(m.phone, "STOP ALL"); };
    await service.connectedSources.refreshDueContinuousGoogleSources();
    const [member] = await sql.begin(async tx => { await tx`select set_config('app.app_id','ntwrk',true)`; return tx`select opted_out from network.members where id=${m.member}`; });
    expect(member!.opted_out).toBe(true);
    expect(await batches(m.person.id)).toBe(0);
    await sql`delete from platform.connected_sources`;
  });

  test("a member who is now under 18 is not scanned", async () => {
    await sql`delete from platform.connected_sources`;
    const m = await connected("+12125550173", "empty");
    await service.accounts.recordAge(m.phone, m.person, 15);
    clock.advance(25 * HOUR);
    googleScanBehavior = "initial";
    const page = await (await apiReq("GET", "/api/sources", m.sid)).json() as { adultsOnly: boolean };
    expect(page.adultsOnly).toBe(true);
    const before = googleCloudCalls.filter(c => c.url.endsWith("/profile-review-source")).length;
    await service.connectedSources.refreshDueContinuousGoogleSources();
    const calls = googleCloudCalls.filter(c => c.url.endsWith("/profile-review-source")).length - before;
    expect(calls).toBe(0);
    expect(await batches(m.person.id)).toBe(0);
    expect((await stored(m.person.id))!.status).toBe("revoked");
    await sql`delete from platform.connected_sources`;
  });

  test("a member who is now under 18 can still disconnect a connected source", async () => {
    await sql`delete from platform.connected_sources`;
    const m = await connected("+12125550176", "empty");
    await sql`insert into platform.person_minor_signals (person_id, at) values (${m.person.id}::uuid, ${new Date(clock.now())})`;
    const page = await (await apiReq("GET", "/api/sources", m.sid)).json() as { adultsOnly: boolean };
    expect(page.adultsOnly).toBe(true);
    expect((await apiReq("DELETE", `/api/sources/${m.sourceId}`, m.sid)).status).toBe(200);
    expect((await stored(m.person.id))!.status).toBe("revoked");
    await sql`delete from platform.connected_sources`;
  });
});
