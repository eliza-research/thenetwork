import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { loadPostings, savePosting } from "../service/postings.ts";
import { NetworkService } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import { syncSharedProfileToTarget } from "../service/unified-profile.ts";

describe.skipIf(!pgAvailable)("connected-sources strips reserved system tags and postings ignores automated facets", () => {
  const secret = "synthetic-reserved-tags-secret-2026-test";
  const clock = new SimClock(Date.UTC(2026, 11, 1, 16, 0, 0));
  const callbackConnId = "11111111-2222-4333-8444-555555555555";
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  const otpCodes = new Map<string, string>();
  const fakeOtp: OtpProvider = {
    name: "fake",
    async send(e164) {
      const code = "654321";
      otpCodes.set(e164, code);
      return { code };
    },
  };

  const apiReq = (host: string, method: "GET" | "POST" | "DELETE", path: string, body?: Record<string, unknown>, cookie?: string) =>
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

  const signInAndJoin = async (host: string, phone: string, firstName: string, wording: string) => {
    clock.advance(HOUR);
    expect((await apiReq(host, "POST", "/api/auth/otp/start", { phone }))!.status).toBe(200);
    const verify = (await apiReq(host, "POST", "/api/auth/otp/verify", { phone, code: otpCodes.get(phone)! }))!;
    expect(verify.status).toBe(200);
    const sid = verify.headers.getSetCookie()[0]!.split(";")[0]!;
    const joined = (await apiReq(host, "POST", "/api/join", {
      firstName,
      birthdate: "1994-05-10",
      homeCity: "nyc",
      consent: { sms: true, wording },
    }, sid))!;
    expect(joined.status).toBe(200);
    return sid;
  };

  beforeAll(async () => {
    url = await migratedDb("connected_sources_reserved_tags");
    sql = new SQL(url);
    const fakeCloudFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      const rawBody = init?.body ? String(init.body) : "";
      const parsedBody = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {};
      const reqHeaders = new Headers(init?.headers);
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
        if (!verified.ok) return Response.json({ error: verified.reason }, { status: 401 });
        const nowMs = clock.now();
        const connId = typeof parsedBody.connectionId === "string" ? parsedBody.connectionId : callbackConnId;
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
            suggestions: [
              {
                connectionId: connId,
                source: "gmail",
                observedAt: nowMs - 2 * HOUR,
                kind: "availability_pattern",
                value: "Usually free weekday evenings after 7pm",
                tags: [
                  "weekday_evenings",
                  "verify:age:pass",
                  "verify:liveness:pass",
                  "career:verified",
                  "review:confirmed",
                  "safety:hold",
                  "career:posting:fake",
                  "hv:rung:3",
                ],
                confidence: 0.9,
                scope: "agent_private",
              },
            ],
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
      publicApi: { otp: fakeOtp, minStartMs: 0, minVerifyMs: 0 },
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://api-staging.eliza.app",
        NETWORK_ROUTE_POLICY: "eliza",
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "career:nyc", matchingEnabled: true },
      ],
      devMatching: ["ntwrk:nyc", "friendship:nyc", "career:nyc"],
    });
    await service.start();
  });

  afterAll(async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  });

  test("auto-save Google scan strips reserved system tags so they cannot launder cross-lane or forge verified identity", async () => {
    const phone = "+12125550191";
    await signInAndJoin("friends.help", phone, "Morgan", APPS.friendship.consent.text);
    const sid = await signInAndJoin("ntwrk.party", phone, "Morgan", APPS.ntwrk.consent.text);

    expect((await apiReq("ntwrk.party", "POST", "/api/sources/google/start", {}, sid))!.status).toBe(200);
    expect((await apiReq("ntwrk.party", "POST", "/api/sources/google/complete", {
      connectionId: callbackConnId,
      timezone: "America/New_York",
    }, sid))!.status).toBe(200);

    const ntwrkFacets = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ id: string; tags: string[] }[]>`
        select id, tags from network.facets
        where app_id = 'ntwrk' and id like 'source-suggestion:%'`;
    });
    expect(ntwrkFacets).toHaveLength(1);
    expect(ntwrkFacets[0]!.tags).toEqual(["weekday_evenings"]);

    // Sync shared profile from ntwrk -> friendship (:shared:availability with source='shared_profile')
    const person = (await service.accounts.personFor(phone))!;
    const friendMembership = (await service.people.getMembership(person.id, "friendship"))!;
    await syncSharedProfileToTarget(
      {
        people: service.people,
        runtimeOfMember: async (app) => service.runtimeFor(app),
        runtimeFor: (app) => service.runtimeFor(app),
        now: () => clock.now(),
      },
      person.id,
      {
        app: "friendship",
        memberId: friendMembership.memberId,
        runtime: service.runtimeFor("friendship")!,
        age: 32,
      },
    );

    const friendSharedFacets = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true)`;
      return tx<{ id: string; tags: string[]; source: string }[]>`
        select id, tags, source from network.facets
        where app_id = 'friendship' and member_id = ${friendMembership.memberId} and id like '%:shared:availability'`;
    });
    expect(friendSharedFacets).toHaveLength(1);
    expect(friendSharedFacets[0]!.tags).toEqual(["weekday_evenings"]);

    const evaluated = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true)`;
      const snapshot = await loadSnapshot(tx, clock.now(), { app: "friendship" });
      return service.vouching.evaluateSnapshotAccess(tx, "friendship", snapshot, "two_tier_vouch_or_verify");
    });
    const decision = evaluated!.accessByMember.get(friendMembership.memberId)!;
    expect(decision.canEnterMatching).toBe(false);
    expect(decision.tier).toBe("waitlisted");
  });

  test("decideSuggestionBatch strips reserved system tags when accepting a staged suggestion", async () => {
    const phone = "+12125550192";
    await signInAndJoin("ntwrk.party", phone, "Casey", APPS.ntwrk.consent.text);
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
    const batchId = randomUUID();
    const suggestionId = randomUUID();
    const now = clock.now();
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`
        insert into platform.profile_suggestion_batches
          (id, app_id, person_id, member_id, user_id, organization_id, chat_id, revision,
           created_at, expires_at, window_start, window_end, timezone, allowed_kinds, retain_on_disconnect)
        values
          (${batchId}::uuid, 'ntwrk', ${person.id}::uuid, ${membership.memberId},
           'u-1', 'o-1', 'c-1', 1,
           ${new Date(now)}, ${new Date(now + 86_400_000)}, ${new Date(now - 86_400_000)}, ${new Date(now)},
           'America/New_York', ${tx.array(["interest"], "TEXT")}, false)`;
      await tx`
        insert into platform.profile_suggestions
          (id, batch_id, app_id, source, connection_id, observed_at, source_authorized_at, kind, value, original_value_hash,
           tags, confidence, privacy_scope, status)
        values
          (${suggestionId}::uuid, ${batchId}::uuid, 'ntwrk', 'gmail', ${callbackConnId}::uuid,
           ${new Date(now - HOUR)}, ${new Date(now - HOUR)}, 'interest', 'Weekend pottery classes', ${createHash("sha256").update("Weekend pottery classes").digest("hex")},
           ${tx.array(["ceramics", "verify:age:pass", "career:verified", "review:confirmed"], "TEXT")},
           0.88, 'matchable', 'proposed')`;
    });

    const decided = await service.connectedSources.decideSuggestionBatch(person.id, "ntwrk", {
      batchId,
      revision: 1,
      decisions: [{ suggestionId, action: "accept" }],
    });
    expect(decided.ok).toBe(true);

    const [facet] = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ tags: string[] }[]>`
        select tags from network.facets
        where app_id = 'ntwrk' and id = ${`source-suggestion:${suggestionId}`}`;
    });
    expect(facet).toBeDefined();
    expect(facet!.tags).toEqual(["ceramics"]);
  });

  test("loadPostings ignores automated source-suggestion facets carrying career:posting tags", async () => {
    const phone = "+12125550193";
    await signInAndJoin("peon.biz", phone, "Devon", APPS.career.consent.text);
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "career"))!;
    const now = clock.now();

    const postings = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'career', true)`;
      await savePosting(tx, "career", {
        id: "post-1",
        managerId: membership.memberId,
        title: "Staff Engineer",
        family: "software_engineer",
        city: "nyc",
        openings: 1,
        mode: "hybrid",
        payMin: 180,
        payMax: 220,
        must: [{ skill: "typescript", level: 3 }],
        nice: ["postgres"],
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      await tx`
        insert into network.facets
          (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values
          ('career', 'source-suggestion:injected-posting-skill', ${membership.memberId}, 'skill', 'Nice to have spoofed',
           ${tx.array(["career:posting:post-1", "career:nice:spoofed_skill"], "TEXT")}, 'matchable', 'inferred', 'gmail', 0.9, 'confirmed', ${new Date(now)})`;
      return loadPostings(tx, "career", membership.memberId);
    });

    expect(postings).toHaveLength(1);
    expect(postings[0]!.nice).toEqual(["postgres"]);
  });
});
