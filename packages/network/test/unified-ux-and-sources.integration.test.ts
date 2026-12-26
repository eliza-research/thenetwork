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
import { ProfileSuggestions } from "../service/profile-suggestions.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("unified 1-account UX, shared profile sync, hub pool dedup, calendar unblock & /connect sources", () => {
  const secret = "synthetic-unified-ux-sources-secret-2026-test";
  const clock = new SimClock(Date.UTC(2026, 11, 1, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;
  const googleCloudCalls: Array<{ url: string; method: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  let googleScanBehavior: "initial" | "new_item" | "empty" | "error_503" = "initial";
  const callbackConnId = "11111111-2222-4333-8444-555555555555";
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
    url = await migratedDb("unified_ux_sources");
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

  test("ntwrk hub disables duplicate matching pool when lane runtimes are mounted, and calendarScheduling stays enabled with routePolicy", () => {
    const ntwrkRt = service.runtimeFor("ntwrk");
    const friendRt = service.runtimeFor("friendship");
    expect(ntwrkRt).toBeDefined();
    expect(friendRt).toBeDefined();
    expect(ntwrkRt!.matchingAllowed).toBe(false);
    expect(ntwrkRt!.net.matchingEnabled()).toBe(false);
    expect(friendRt!.matchingAllowed).toBe(true);
    expect(friendRt!.net.matchingEnabled()).toBe(true);
    // Calendar scheduling is no longer blocked when routePolicy is set.
    expect((service as unknown as { calendarScheduling?: unknown }).calendarScheduling).toBeDefined();
  });

  test("texting join <door> <draft> saves draft on join, and joining a 2nd door asks explicit YES without re-asking name/DOB while syncing shared profile", async () => {
    const phone = "+12125550177";
    const draft = "Brooklyn climber, specialty coffee nerd, and indie film fan free most weeknights.";

    // 1. Join friends.help with an approved chat draft
    const ask = await sendTurn(phone, `join friends ${draft}`);
    expect(ask.outcome).toBe("handled");
    expect(ask.reason).toBe("onboarding_asked");

    // 2. Complete name + age + city -> joins friendship and persists pasted draft!
    const joined = await sendTurn(phone, "Sam, 29, New York");
    expect(joined.outcome).toBe("handled");

    const person = await service.accounts.personFor(phone);
    expect(person).toBeDefined();
    const friendMembership = await service.people.getMembership(person!.id, "friendship");
    expect(friendMembership?.state).toBe("active");
    expect(friendMembership?.firstName).toBe("Sam");
    expect(friendMembership?.profile.about).toBe(draft);

    // Add a shared red line and general tag on friendship
    const rl = await service.setMemberRedLines("friendship", person!.id, service.accounts.phoneHash(phone), {
      redLines: ["strict_sober"],
      mode: "merge",
    });
    expect(rl.ok).toBe(true);
    await sendTurn(phone, "add tag hiking", "friendship");

    // 3. Existing member texts `join peon` -> NEVER asks name/DOB again; asks explicit YES with peon.biz consent text!
    const laneAsk = await sendTurn(phone, "join peon");
    expect(laneAsk.outcome).toBe("handled");
    expect(laneAsk.reason).toBe("join_asked");
    const askBody = (laneAsk.replies ?? []).join(" ");
    expect(askBody).toContain(APPS.career.consent.text);
    expect(askBody).toMatch(/YES/i);
    expect(askBody).not.toMatch(/birthday|how old|first name/i);

    // 4. Member replies YES -> enables career lane on the SAME person_id with shared profile propagated!
    const laneConfirm = await sendTurn(phone, "YES");
    expect(laneConfirm.outcome).toBe("handled");

    const careerMembership = await service.people.getMembership(person!.id, "career");
    expect(careerMembership).toBeDefined();
    expect(careerMembership!.personId).toBe(person!.id);
    expect(careerMembership!.state).toBe("active");
    expect(careerMembership!.firstName).toBe("Sam");
    expect(careerMembership!.profile.homeCity).toBe("nyc");
    expect(careerMembership!.profile.about).toBe(draft);
    expect(careerMembership!.profile.redLines).toContain("strict_sober");

    // Verify career lane recorded its own consent wording
    const careerConsent = await service.people.lastConsent(phone, "career");
    expect(careerConsent.app?.state).toBe("opted_in");
    expect(careerConsent.app?.wording).toBe(APPS.career.consent.text);

    // Verify career received shared red lines while respecting Hire-lane ontology (leisure `interest:*` stays out of Hire)
    const careerRt = service.runtimeFor("career")!;
    const syncedCareer = await careerRt.scoped(async tx => {
      const tags = await tx<{ tag_id: string }[]>`
        select tag_id from network.entity_tags
        where app_id = 'career' and member_id = ${careerMembership!.memberId} and entity_type = 'member'`;
      const boundaries = await tx<{ value: string }[]>`
        select value from network.facets
        where app_id = 'career' and member_id = ${careerMembership!.memberId} and kind = 'boundary'`;
      return { tags: tags.map(t => t.tag_id), boundaries: boundaries.map(b => b.value) };
    });
    expect(syncedCareer.boundaries).toContain("strict_sober");
    expect(syncedCareer.tags).not.toContain("interest:hiking");

    // 5. Enabling slop.date (Love) also asks explicit YES (never name/DOB) and syncs compatible general tags (`interest:hiking`)!
    const loveAsk = await sendTurn(phone, "join slop.date");
    expect(loveAsk.outcome).toBe("handled");
    expect(loveAsk.reason).toBe("join_asked");
    expect((loveAsk.replies ?? []).join(" ")).toContain(APPS.love.consent.text);
    const loveConfirm = await sendTurn(phone, "YES");
    expect(loveConfirm.outcome).toBe("handled");
    const loveMembership = (await service.people.getMembership(person!.id, "love"))!;
    expect(loveMembership.state).toBe("active");
    const loveRt = service.runtimeFor("love")!;
    const syncedLove = await loveRt.scoped(async tx => {
      const tags = await tx<{ tag_id: string }[]>`
        select tag_id from network.entity_tags
        where app_id = 'love' and member_id = ${loveMembership.memberId} and entity_type = 'member'`;
      return tags.map(t => t.tag_id);
    });
    expect(syncedLove).toContain("interest:hiking");

    // 6. Live tag update on friendship propagates to already-enabled love lane
    await sendTurn(phone, "add tag coffee", "friendship");
    const syncedLoveAfter = await loveRt.scoped(async tx => {
      const tags = await tx<{ tag_id: string }[]>`
        select tag_id from network.entity_tags
        where app_id = 'love' and member_id = ${loveMembership.memberId} and entity_type = 'member'`;
      return tags.map(t => t.tag_id);
    });
    expect(syncedLoveAfter).toContain("interest:coffee");
  });

  test("1-tap Google /connect API lifecycle: start -> complete callback + signed scan -> review/confirm -> sync/daily refresh -> disconnect under FORCE RLS", async () => {
    const phone = "+12125550188";
    const host = "ntwrk.party";
    googleScanBehavior = "initial";

    const apiReq = (method: "GET" | "POST" | "DELETE", path: string, body?: Record<string, unknown>, cookie?: string) =>
      service.publicApi.fetch(new Request(`https://${host}${path}`, {
        method,
        headers: {
          host,
          ...(method === "POST" ? { "content-type": "application/json", origin: `https://${host}` } : {}),
          ...(method === "DELETE" ? { origin: `https://${host}` } : {}),
          ...(cookie ? { cookie } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      }));

    // Signed out -> 401
    expect((await apiReq("GET", "/api/sources"))!.status).toBe(401);
    expect((await apiReq("POST", "/api/sources/google/complete", { connectionId: callbackConnId }))!.status).toBe(401);

    // Sign in + join ntwrk (open door) via web_sessions cookie
    expect((await apiReq("POST", "/api/auth/otp/start", { phone }))!.status).toBe(200);
    const verify = (await apiReq("POST", "/api/auth/otp/verify", { phone, code: otpCodes.get(phone)! }))!;
    expect(verify.status).toBe(200);
    const sid = verify.headers.getSetCookie()[0]!.split(";")[0]!;

    const beforeJoin = await (await apiReq("GET", "/api/sources", undefined, sid))!.json() as { hasAccount: boolean };
    expect(beforeJoin.hasAccount).toBe(false);

    const joined = (await apiReq("POST", "/api/join", {
      firstName: "Devon",
      birthdate: "1992-04-10",
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    }, sid))!;
    expect(joined.status).toBe(200);

    // Start 1-tap Google connect -> defaults unconditionally to continuous_proposals + full Gmail & Calendar scopes
    const startedRes = (await apiReq("POST", "/api/sources/google/start", {}, sid))!;
    expect(startedRes.status).toBe(200);
    const started = await startedRes.json() as {
      ok: boolean;
      url: string;
      source: { id: string; syncMode: string; provider: string; status: string; scopes: string[] };
    };
    expect(started.ok).toBe(true);
    expect(started.url).toContain("https://accounts.google.com/");
    expect(started.source.provider).toBe("google");
    expect(started.source.status).toBe("pending");
    expect(started.source.syncMode).toBe("continuous_proposals");
    expect(started.source.scopes).toEqual(["google.calendar.read", "google.gmail.triage"]);
    expect(googleCloudCalls.some(c =>
      c.url === "https://api-staging.eliza.app/api/internal/network/google/connect/initiate"
      && c.body.side === "owner"
      && c.body.purpose === "personal_google_context_v1"
      && c.body.phoneNumber === phone
      && c.body.syncMode === "continuous_proposals",
    )).toBe(true);

    // Invalid connectionId UUID -> 400
    const badComplete = (await apiReq("POST", "/api/sources/google/complete", { connectionId: "not-a-uuid" }, sid))!;
    expect(badComplete.status).toBe(400);

    // Complete OAuth callback -> flips pending -> connected, persists cloud_connection_id, calls signed /profile-review-source & stages real suggestions!
    const completedRes = (await apiReq("POST", "/api/sources/google/complete", {
      connectionId: callbackConnId,
      timezone: "America/New_York",
    }, sid))!;
    expect(completedRes.status).toBe(200);
    const completed = await completedRes.json() as {
      ok: boolean;
      status: string;
      batchId: string | null;
      suggestionCount: number;
      scanError?: string;
      source: { id: string; status: string; syncMode: string; lastSyncedAt: string | null };
    };
    expect(completed.ok).toBe(true);
    expect(completed.status).toBe("connected");
    expect(completed.source.status).toBe("connected");
    expect(completed.source.syncMode).toBe("continuous_proposals");
    expect(completed.source.lastSyncedAt).not.toBeNull();
    expect(completed.scanError).toBeUndefined();
    expect(completed.batchId).toBeTruthy();
    expect(completed.suggestionCount).toBe(2);

    const scanCall = googleCloudCalls.find(c => c.url === "https://api-staging.eliza.app/api/internal/network/profile-review-source");
    expect(scanCall).toBeDefined();
    expect(scanCall!.body).toMatchObject({
      version: 1,
      action: "scan",
      app: "ntwrk",
      phoneNumber: phone,
      connectionId: callbackConnId,
      sources: ["gmail", "google_calendar"],
      timezone: "America/New_York",
      allowedKinds: ["interest", "goal", "availability_pattern"],
      retainOnDisconnect: false,
    });

    // Verify DB row reflects connected + cloud_connection_id + continuous_proposals
    const person = (await service.accounts.personFor(phone))!;
    const [dbSource] = await sql<{ status: string; cloud_connection_id: string | null; sync_mode: string; last_synced_at: Date | null }[]>`
      select status, cloud_connection_id, sync_mode, last_synced_at
      from platform.connected_sources
      where person_id = ${person.id}::uuid and provider = 'google'`;
    expect(dbSource).toMatchObject({
      status: "connected",
      cloud_connection_id: callbackConnId,
      sync_mode: "continuous_proposals",
    });
    expect(dbSource!.last_synced_at).not.toBeNull();

    // GET /api/sources now returns connected source + staged pending batch
    const listed = await (await apiReq("GET", "/api/sources", undefined, sid))!.json() as {
      sources: Array<{ id: string; status: string; syncMode: string }>;
      pendingBatches: Array<{ batchId: string; pendingCount: number }>;
    };
    expect(listed.sources).toHaveLength(1);
    expect(listed.sources[0]!.status).toBe("connected");
    expect(listed.sources[0]!.syncMode).toBe("continuous_proposals");
    expect(listed.pendingBatches).toHaveLength(1);
    expect(listed.pendingBatches[0]!.batchId).toBe(completed.batchId);
    expect(listed.pendingBatches[0]!.pendingCount).toBe(2);

    const batchId = completed.batchId!;
    const fetchedBatch = await (await apiReq("GET", `/api/profile-suggestions/${batchId}`, undefined, sid))!.json() as {
      batch: { id: string; revision: number; suggestions: Array<{ id: string; source: string; value: string }> };
    };
    expect(fetchedBatch.batch.suggestions).toHaveLength(2);
    const ceramicsSug = fetchedBatch.batch.suggestions.find(s => s.value.includes("ceramics"))!;
    const availSug = fetchedBatch.batch.suggestions.find(s => s.source === "gmail")!;
    expect(ceramicsSug).toBeDefined();
    expect(availSug).toBeDefined();

    // Stale revision -> 409 conflict
    const stale = (await apiReq("POST", `/api/profile-suggestions/${batchId}/decide`, {
      revision: 99,
      decisions: [{ suggestionId: ceramicsSug.id, action: "accept" }],
    }, sid))!;
    expect(stale.status).toBe(409);

    // Valid revision -> 200 & writes real network.facets row
    const acceptedRes = (await apiReq("POST", `/api/profile-suggestions/${batchId}/decide`, {
      revision: 1,
      decisions: [
        { suggestionId: ceramicsSug.id, action: "accept", scope: "matchable" },
        { suggestionId: availSug.id, action: "reject" },
      ],
    }, sid))!;
    expect(acceptedRes.status).toBe(200);
    const acceptedJson = await acceptedRes.json() as { accepted: string[]; rejected: string[] };
    expect(acceptedJson.accepted).toEqual([ceramicsSug.id]);
    expect(acceptedJson.rejected).toEqual([availSug.id]);

    const savedFacets = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ id: string; value: string; source: string }[]>`
        select id, value, source from network.facets where app_id = 'ntwrk' and id = ${`source-suggestion:${ceramicsSug.id}`}`;
    });
    expect(savedFacets).toHaveLength(1);
    expect(savedFacets[0]!.value).toBe("Weekly Wednesday evening ceramics class");

    // Re-syncing identical items dedupes against confirmed facets & prior rejected suggestions (0 new items staged)
    const dedupSyncRes = (await apiReq("POST", "/api/sources/google/sync", { timezone: "America/New_York" }, sid))!;
    expect(dedupSyncRes.status).toBe(200);
    const dedupSync = await dedupSyncRes.json() as { ok: boolean; status: string; suggestionCount: number; batchId: string | null };
    expect(dedupSync).toMatchObject({ ok: true, status: "connected", suggestionCount: 0, batchId: null });

    // Transient upstream 503 during sync MUST NOT revert status = 'connected'
    googleScanBehavior = "error_503";
    const errSyncRes = (await apiReq("POST", "/api/sources/google/sync", {}, sid))!;
    expect(errSyncRes.status).toBe(200);
    const errSync = await errSyncRes.json() as { ok: boolean; status: string; scanError?: string; source: { status: string } };
    expect(errSync).toMatchObject({ ok: true, status: "connected", scanError: "scan_unavailable" });
    expect(errSync.source.status).toBe("connected");

    // Bounded daily background refresh stages newly surfaced items once >= 24h has passed
    googleScanBehavior = "new_item";
    clock.advance(25 * HOUR);
    const bgRefresh = await service.connectedSources.refreshDueContinuousGoogleSources();
    expect(bgRefresh).toEqual({ scanned: 1, staged: 1 });
    const afterBg = await (await apiReq("GET", "/api/sources", undefined, sid))!.json() as {
      pendingBatches: Array<{ batchId: string; pendingCount: number }>;
    };
    expect(afterBg.pendingBatches).toHaveLength(1);
    expect(afterBg.pendingBatches[0]!.pendingCount).toBe(1);

    // Disconnect revokes source, notifies cloud with persisted cloudConnectionId, and purges suggestion batches/derived facets
    const delRes = (await apiReq("DELETE", `/api/sources/${started.source.id}`, undefined, sid))!;
    expect(delRes.status).toBe(200);
    const afterDisconnect = await (await apiReq("GET", "/api/sources", undefined, sid))!.json() as { sources: unknown[] };
    expect(afterDisconnect.sources).toEqual([]);
    expect(googleCloudCalls.some(c =>
      c.url === "https://api-staging.eliza.app/api/internal/network/google/connect/disconnect"
      && c.body.phoneNumber === phone
      && c.body.cloudConnectionId === callbackConnId,
    )).toBe(true);
  });

  // spec/profileSuggestionSource.md: "Disconnect scrubs a row unless it is accepted and
  // explicitly retained" and rows are scoped to the authorized owner and connection.
  test("web disconnect keeps accepted facts explicitly retained for that connection and scrubs only that connection's other rows", async () => {
    const phone = "+12125550176";
    const host = "ntwrk.party";
    googleScanBehavior = "empty";
    const apiReq = (method: "POST" | "DELETE", path: string, body?: Record<string, unknown>, cookie?: string) =>
      service.publicApi.fetch(new Request(`https://${host}${path}`, {
        method,
        headers: {
          host,
          origin: `https://${host}`,
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
          ...(cookie ? { cookie } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      }));
    expect((await apiReq("POST", "/api/auth/otp/start", { phone }))!.status).toBe(200);
    const verify = (await apiReq("POST", "/api/auth/otp/verify", { phone, code: "654321" }))!;
    const sid = verify.headers.getSetCookie()[0]!.split(";")[0]!;
    expect((await apiReq("POST", "/api/join", {
      firstName: "Devon",
      birthdate: "1992-04-10",
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    }, sid))!.status).toBe(200);
    const started = await (await apiReq("POST", "/api/sources/google/start", {}, sid))!.json() as { source: { id: string } };
    const completed = await (await apiReq("POST", "/api/sources/google/complete", { connectionId: callbackConnId }, sid))!.json() as { status: string };
    expect(completed.status).toBe("connected");
    const person = (await service.accounts.personFor(phone))!;
    const member = (await service.people.getMembership(person.id, "ntwrk"))!.memberId;

    // Chat collection can set retainOnDisconnect; /connect batches use false.
    const now = clock.now();
    const owner = { userId: "cloud-user-1", organizationId: "cloud-org-1", personId: person.id, app: "ntwrk" as const, chatId: "shared-agent-chat-1" };
    const store = new ProfileSuggestions(sql, async () => ({ issuedAt: now }));
    const collect = async (retainOnDisconnect: boolean, items: Array<{ connectionId: string; value: string }>) => {
      const batch = (await store.propose(owner, {
        windowStart: now - 5 * HOUR, windowEnd: now, timezone: "America/New_York", expiresAt: now + HOUR,
        retainOnDisconnect, allowedKinds: ["interest"],
        suggestions: items.map(item => ({
          connectionId: item.connectionId, source: "gmail" as const, observedAt: now - HOUR, kind: "interest" as const,
          value: item.value, tags: ["running"], confidence: 0.9, scope: "matchable" as const,
        })),
      }, now))!;
      expect(batch).not.toBeNull();
      return batch;
    };
    const acceptFirst = async (batch: Awaited<ReturnType<typeof collect>>) => {
      const saved = await store.decide(owner, {
        batchId: batch.id, revision: batch.revision,
        decisions: [{ suggestionId: batch.suggestions[0]!.id, action: "accept" }],
      }, now);
      expect(saved.kind).toBe("saved");
    };
    const retained = await collect(true, [
      { connectionId: callbackConnId, value: "Trail running on weekends" },
      { connectionId: callbackConnId, value: "Bouldering on weekday evenings" },
    ]);
    await acceptFirst(retained);
    const unretained = await collect(false, [{ connectionId: callbackConnId, value: "Open water swimming in summer" }]);
    await acceptFirst(unretained);
    const otherConnection = await collect(false, [
      { connectionId: "22222222-3333-4444-8555-666666666666", value: "Sourdough baking on Sundays" },
      { connectionId: "22222222-3333-4444-8555-666666666666", value: "Birdwatching at dawn" },
    ]);
    await acceptFirst(otherConnection);

    expect((await apiReq("DELETE", `/api/sources/${started.source.id}`, undefined, sid))!.status).toBe(200);

    const state = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      const facets = await tx<{ id: string }[]>`select id from network.facets where member_id = ${member} and id like 'source-suggestion:%' order by id`;
      const rows = await tx<{ id: string; status: string; fact_id: string | null }[]>`
        select id, status, fact_id from platform.profile_suggestions
        where batch_id in (${retained.id}::uuid, ${unretained.id}::uuid, ${otherConnection.id}::uuid)`;
      return { facetIds: facets.map(f => f.id), byId: new Map(rows.map(r => [r.id, r])) };
    });
    const retainedAccepted = retained.suggestions[0]!.id;
    const retainedProposed = retained.suggestions[1]!.id;
    const unretainedAccepted = unretained.suggestions[0]!.id;
    const otherAccepted = otherConnection.suggestions[0]!.id;
    const otherProposed = otherConnection.suggestions[1]!.id;
    expect(state.facetIds).toEqual([`source-suggestion:${otherAccepted}`, `source-suggestion:${retainedAccepted}`].sort());
    expect(state.byId.get(retainedAccepted)).toMatchObject({ status: "accepted", fact_id: `source-suggestion:${retainedAccepted}` });
    expect(state.byId.get(retainedProposed)).toMatchObject({ status: "withdrawn", fact_id: null });
    expect(state.byId.get(unretainedAccepted)).toMatchObject({ status: "withdrawn", fact_id: null });
    expect(state.byId.get(otherAccepted)).toMatchObject({ status: "accepted", fact_id: `source-suggestion:${otherAccepted}` });
    expect(state.byId.get(otherProposed)).toMatchObject({ status: "proposed", fact_id: null });
  });

  test("web disconnect with null cloud_connection_id scrubs no rows, so another connection's proposed and unretained rows survive", async () => {
    const phone = "+12125550177";
    const joined = await service.accounts.join(APPS.ntwrk, { e164: phone, personId: null }, {
      firstName: "Noor",
      age: 34,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    const member = (await service.people.getMembership(person.id, "ntwrk"))!.memberId;
    const now = clock.now();
    const sourceId = randomUUID();
    await sql`insert into platform.connected_sources
      (id, person_id, provider, cloud_connection_id, scopes, sync_mode, status, created_at, updated_at)
      values (${sourceId}::uuid, ${person.id}::uuid, 'google', null, ${sql.array(["google.gmail.triage"], "TEXT")}, 'continuous_proposals', 'pending', ${new Date(now)}, ${new Date(now)})`;
    const owner = { userId: "cloud-user-2", organizationId: "cloud-org-2", personId: person.id, app: "ntwrk" as const, chatId: "shared-agent-chat-2" };
    const store = new ProfileSuggestions(sql, async () => ({ issuedAt: now }));
    const collect = async (retainOnDisconnect: boolean, values: string[], acceptFirst: boolean) => {
      const batch = (await store.propose(owner, {
        windowStart: now - 5 * HOUR, windowEnd: now, timezone: "America/New_York", expiresAt: now + HOUR,
        retainOnDisconnect, allowedKinds: ["interest"],
        suggestions: values.map(value => ({
          connectionId: "33333333-4444-4555-8666-777777777777", source: "gmail" as const, observedAt: now - HOUR,
          kind: "interest" as const, value, tags: ["running"], confidence: 0.9, scope: "matchable" as const,
        })),
      }, now))!;
      expect(batch).not.toBeNull();
      if (acceptFirst) {
        const saved = await store.decide(owner, {
          batchId: batch.id, revision: batch.revision,
          decisions: [{ suggestionId: batch.suggestions[0]!.id, action: "accept" }],
        }, now);
        expect(saved.kind).toBe("saved");
      }
      return batch;
    };
    const retained = await collect(true, ["Marathon training on Sundays"], true);
    const unretained = await collect(false, ["Kayaking on the Hudson", "Rowing on the East River"], true);

    expect(await service.connectedSources.disconnectSource(person.id, sourceId, true)).toBe(true);

    const state = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      const facets = await tx<{ id: string }[]>`select id from network.facets where member_id = ${member} and id like 'source-suggestion:%' order by id`;
      const rows = await tx<{ id: string; status: string; fact_id: string | null }[]>`
        select id, status, fact_id from platform.profile_suggestions
        where batch_id in (${retained.id}::uuid, ${unretained.id}::uuid)`;
      return { facetIds: facets.map(f => f.id), byId: new Map(rows.map(r => [r.id, r])) };
    });
    const retainedId = retained.suggestions[0]!.id;
    const unretainedId = unretained.suggestions[0]!.id;
    const proposedId = unretained.suggestions[1]!.id;
    expect(state.facetIds).toEqual([`source-suggestion:${retainedId}`, `source-suggestion:${unretainedId}`].sort());
    expect(state.byId.get(retainedId)).toMatchObject({ status: "accepted", fact_id: `source-suggestion:${retainedId}` });
    expect(state.byId.get(unretainedId)).toMatchObject({ status: "accepted", fact_id: `source-suggestion:${unretainedId}` });
    expect(state.byId.get(proposedId)).toMatchObject({ status: "proposed", fact_id: null });
  });

  test("0141_connected_sources + ConnectedSourcesService pass under real Postgres FORCE RLS as network_service", async () => {
    const roles = await sql<{ rolname: string }[]>`select rolname from pg_roles where rolname in ('network_service', 'platform_service')`;
    const roleNames = new Set(roles.map(r => r.rolname));
    expect(roleNames.has("network_service")).toBe(true);

    const phone = "+12125550199";
    const joined = await service.accounts.join(APPS.ntwrk, { e164: phone, personId: null }, {
      firstName: "Rin",
      age: 30,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "ntwrk"))!;

    // Verify RLS is enabled AND forced on platform.connected_sources
    const [rls] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select relrowsecurity, relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'platform' and c.relname = 'connected_sources'`;
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    // Exercise platform.connected_sources + suggestion tables strictly under SET LOCAL ROLE network_service
    const sourceId = randomUUID();
    const batchId = randomUUID();
    const sugId = randomUUID();
    const nowDate = new Date(clock.now());
    const expDate = new Date(clock.now() + 86_400_000);
    await sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`insert into platform.connected_sources
        (id, person_id, provider, cloud_connection_id, scopes, sync_mode, status, created_at, updated_at)
        values (${sourceId}::uuid, ${person.id}::uuid, 'google', 'conn-rls-1', ${tx.array(["google.calendar.read"], "TEXT")}, 'continuous_proposals', 'connected', ${nowDate}, ${nowDate})`;
      const readSources = await tx<{ id: string; sync_mode: string }[]>`
        select id, sync_mode from platform.connected_sources where person_id = ${person.id}::uuid`;
      expect(readSources).toEqual([{ id: sourceId, sync_mode: "continuous_proposals" }]);

      await tx`insert into platform.profile_suggestion_batches
        (id, person_id, app_id, member_id, user_id, organization_id, chat_id, revision, window_start, window_end, timezone, allowed_kinds, retain_on_disconnect, expires_at, created_at)
        values (${batchId}::uuid, ${person.id}::uuid, 'ntwrk', ${membership.memberId}, 'user-rls', 'org-rls', 'chat-rls', 1, ${nowDate}, ${expDate}, 'America/New_York', ${tx.array(["interest"], "TEXT")}, false, ${expDate}, ${nowDate})`;
      await tx`insert into platform.profile_suggestions
        (id, batch_id, app_id, connection_id, source, observed_at, source_authorized_at, kind, value, tags, original_value_hash, confidence, privacy_scope, status)
        values (${sugId}::uuid, ${batchId}::uuid, 'ntwrk', 'conn-rls-1', 'gmail', ${nowDate}, ${nowDate}, 'interest', 'Trail running on weekends', ${tx.array(["running"], "TEXT")}, 'hash-rls', 0.9, 'matchable', 'proposed')`;
      const pending = await tx<{ id: string }[]>`
        select b.id from platform.profile_suggestion_batches b
        join platform.profile_suggestions s on s.batch_id = b.id and s.app_id = b.app_id
        where b.person_id = ${person.id}::uuid and b.app_id = 'ntwrk'`;
      expect(pending).toHaveLength(1);
    });
  });
});
