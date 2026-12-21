import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { publicAppId, type AppId, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("unified 1-account UX, shared profile sync, hub pool dedup, calendar unblock & /connect sources", () => {
  const secret = "synthetic-unified-ux-sources-secret-2026-test";
  const clock = new SimClock(Date.UTC(2026, 11, 1, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;
  const googleCloudCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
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
      const parsedBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      googleCloudCalls.push({ url: target, method: init?.method ?? "GET", body: parsedBody });
      if (target.endsWith("/api/internal/network/google/connect/initiate")) {
        return Response.json({
          ok: true,
          authUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-state-1",
          url: "https://accounts.google.com/o/oauth2/v2/auth?state=test-state-1",
          connectionId: "eliza-google-conn-1",
          state: "test-state-1",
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

  test("1-tap Google /connect API lifecycle: start -> sync-mode -> staged suggestion review -> disconnect under FORCE RLS", async () => {
    const phone = "+12125550188";
    const host = "ntwrk.party";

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

    // Start 1-tap Google connect -> hits Eliza Cloud vault + creates connected_sources row
    const startedRes = (await apiReq("POST", "/api/sources/google/start", {
      capabilities: ["google.calendar.read", "google.gmail.triage"],
      syncMode: "continuous_proposals",
      returnPath: "/connect",
    }, sid))!;
    expect(startedRes.status).toBe(200);
    const started = await startedRes.json() as { ok: boolean; url: string; source: { id: string; syncMode: string; provider: string } };
    expect(started.ok).toBe(true);
    expect(started.url).toContain("https://accounts.google.com/");
    expect(started.source.provider).toBe("google");
    expect(started.source.syncMode).toBe("continuous_proposals");
    expect(googleCloudCalls.some(c =>
      c.url === "https://api-staging.eliza.app/api/internal/network/google/connect/initiate"
      && c.body.side === "owner"
      && c.body.purpose === "personal_google_context_v1"
      && c.body.phoneNumber === phone,
    )).toBe(true);

    // Update sync mode to scheduling_freebusy
    const modeRes = (await apiReq("POST", `/api/sources/${started.source.id}/sync-mode`, { syncMode: "scheduling_freebusy" }, sid))!;
    expect(modeRes.status).toBe(200);
    const modeJson = await modeRes.json() as { source: { syncMode: string } };
    expect(modeJson.source.syncMode).toBe("scheduling_freebusy");

    // Stage a profile suggestion batch in Postgres (as Eliza Cloud extraction does) and review + confirm it!
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
    const batchId = randomUUID();
    const sugId = randomUUID();
    const nowDate = new Date(clock.now());
    const expDate = new Date(clock.now() + 86_400_000);
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`insert into platform.profile_suggestion_batches
        (id, person_id, app_id, member_id, user_id, organization_id, chat_id, revision, window_start, window_end, timezone, allowed_kinds, retain_on_disconnect, expires_at, created_at)
        values (${batchId}::uuid, ${person.id}::uuid, 'ntwrk', ${membership.memberId}, 'user-1', 'org-1', 'chat-1', 1, ${nowDate}, ${expDate}, 'America/New_York', ${tx.array(["interest", "goal", "availability_pattern"], "TEXT")}, false, ${expDate}, ${nowDate})`;
      await tx`insert into platform.profile_suggestions
        (id, batch_id, app_id, connection_id, source, observed_at, source_authorized_at, kind, value, tags, original_value_hash, confidence, privacy_scope, status)
        values (${sugId}::uuid, ${batchId}::uuid, 'ntwrk', 'eliza-google-conn-1', 'google_calendar', ${nowDate}, ${nowDate}, 'interest', 'Weekly Wednesday evening ceramics class', ${tx.array(["ceramics"], "TEXT")}, 'hash-1', 0.9, 'matchable', 'proposed')`;
    });

    const listed = await (await apiReq("GET", "/api/sources", undefined, sid))!.json() as {
      sources: Array<{ id: string; syncMode: string }>;
      pendingBatches: Array<{ batchId: string; pendingCount: number }>;
    };
    expect(listed.sources).toHaveLength(1);
    expect(listed.sources[0]!.syncMode).toBe("scheduling_freebusy");
    expect(listed.pendingBatches).toHaveLength(1);
    expect(listed.pendingBatches[0]!.batchId).toBe(batchId);

    const fetchedBatch = await (await apiReq("GET", `/api/profile-suggestions/${batchId}`, undefined, sid))!.json() as {
      batch: { id: string; revision: number; suggestions: Array<{ id: string; value: string }> };
    };
    expect(fetchedBatch.batch.suggestions[0]!.value).toContain("ceramics");

    // Stale revision -> 409 conflict
    const stale = (await apiReq("POST", `/api/profile-suggestions/${batchId}/decide`, {
      revision: 99,
      decisions: [{ suggestionId: sugId, action: "accept" }],
    }, sid))!;
    expect(stale.status).toBe(409);

    // Valid revision -> 200 & writes real network.facets row
    const acceptedRes = (await apiReq("POST", `/api/profile-suggestions/${batchId}/decide`, {
      revision: 1,
      decisions: [{ suggestionId: sugId, action: "accept", scope: "matchable" }],
    }, sid))!;
    expect(acceptedRes.status).toBe(200);
    const acceptedJson = await acceptedRes.json() as { accepted: string[]; rejected: string[] };
    expect(acceptedJson.accepted).toEqual([sugId]);

    const savedFacets = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ id: string; value: string; source: string }[]>`
        select id, value, source from network.facets where app_id = 'ntwrk' and id = ${`source-suggestion:${sugId}`}`;
    });
    expect(savedFacets).toHaveLength(1);
    expect(savedFacets[0]!.value).toBe("Weekly Wednesday evening ceramics class");

    // Disconnect revokes source, notifies cloud, and purges suggestion batches/derived facets
    const delRes = (await apiReq("DELETE", `/api/sources/${started.source.id}`, undefined, sid))!;
    expect(delRes.status).toBe(200);
    const afterDisconnect = await (await apiReq("GET", "/api/sources", undefined, sid))!.json() as { sources: unknown[] };
    expect(afterDisconnect.sources).toEqual([]);
    expect(googleCloudCalls.some(c =>
      c.url === "https://api-staging.eliza.app/api/internal/network/google/connect/disconnect"
      && c.body.phoneNumber === phone
      && c.body.cloudConnectionId === "eliza-google-conn-1",
    )).toBe(true);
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
