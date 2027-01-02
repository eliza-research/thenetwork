import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { HOUR, MINUTE, SimClock, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { staffUser } from "@thenetwork/platform/staff";

describe.skipIf(!pgAvailable)("ConnectedSourcesService refresh starvation, 403 revocation, erasure & ban disconnect", () => {
  const secret = "synthetic-cs-refresh-erasure-secret-2026";
  const clock = new SimClock(Date.UTC(2026, 11, 10, 14, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;

  const cloudDisconnectCalls: Array<{ personId: string; phoneNumber?: string; cloudConnectionId?: string }> = [];
  const cloudScanCalls: string[] = [];
  const scanModeByPerson = new Map<string, "ok" | "error_503" | "error_403">();
  const connIdByPerson = new Map<string, string>();
  let suggestionCounter = 0;

  const safetyAdmin = staffUser(
    "staff-admin",
    [
      { role: "admin", app: "*" },
      { role: "safety", app: "*" },
    ],
    "token",
  );

  async function createJoinedConnectedUser(phone: string, firstName: string) {
    const joined = await service.accounts.join(APPS.ntwrk, { e164: phone, personId: null }, {
      firstName,
      age: 30,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
    const rt = service.runtimeFor("ntwrk", "nyc")!;
    await service.createMember(rt, membership, {
      age: 30,
      recordedAge: null,
      firstName,
      homeCity: "nyc",
    });
    const connId = randomUUID();
    connIdByPerson.set(person.id, connId);
    const completed = await service.connectedSources.completeGoogleConnect({
      personId: person.id,
      app: "ntwrk",
      e164: phone,
      connectionId: connId,
    });
    expect(completed.ok).toBe(true);
    if (completed.ok) expect(completed.scanError).toBeUndefined();
    return { person, membership, connId, rt };
  }

  beforeAll(async () => {
    url = await migratedDb("cs_refresh_erasure");
    sql = new SQL(url);
    const fakeCloudFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      const rawBody = init?.body ? String(init.body) : "";
      const parsedBody = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {};
      const reqHeaders = new Headers(init?.headers);

      if (target.endsWith("/api/internal/network/profile-review-source")) {
        const verified = await svcVerify(secret, {
          method: "POST",
          path: "/api/internal/network/profile-review-source",
          headers: reqHeaders,
          body: rawBody,
          nowS: Math.floor(clock.now() / 1000),
        });
        if (!verified.ok) return Response.json({ error: verified.reason }, { status: 401 });

        const personId = String(parsedBody.personId);
        cloudScanCalls.push(personId);
        const mode = scanModeByPerson.get(personId) ?? "ok";
        if (mode === "error_503") return Response.json({ error: "source_unavailable" }, { status: 503 });
        if (mode === "error_403") return Response.json({ error: "source_authorization_denied" }, { status: 403 });

        const nowMs = clock.now();
        const connId = typeof parsedBody.connectionId === "string" ? parsedBody.connectionId : randomUUID();
        const responsePayload = {
          version: 1 as const,
          purpose: "network-profile-learning-scan-v1" as const,
          requestSha256: createHash("sha256").update(rawBody).digest("hex"),
          requestNonce: String(parsedBody.requestNonce),
          userId: `cloud-user-${personId.slice(0, 8)}`,
          organizationId: "cloud-org-1",
          personId,
          app: String(parsedBody.app),
          chatId: `chat-${personId.slice(0, 8)}`,
          connectionId: connId,
          issuedAt: nowMs,
          expiresAt: nowMs + 60_000,
          proposal: {
            windowStart: Number(parsedBody.windowStart),
            windowEnd: Number(parsedBody.windowEnd),
            timezone: String(parsedBody.timezone),
            expiresAt: nowMs + 86_400_000,
            retainOnDisconnect: false,
            allowedKinds: parsedBody.allowedKinds,
            suggestions: [
              {
                connectionId: connId,
                source: "google_calendar",
                observedAt: nowMs - HOUR,
                kind: "interest",
                value: `Weekend pottery studio group ${++suggestionCounter}`,
                tags: ["pottery"],
                confidence: 0.9,
                scope: "matchable",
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

      if (target.endsWith("/api/internal/network/google/connect/disconnect")) {
        const verified = await svcVerify(secret, {
          method: "POST",
          path: "/api/internal/network/google/connect/disconnect",
          headers: reqHeaders,
          body: rawBody,
          nowS: Math.floor(clock.now() / 1000),
        });
        expect(verified.ok).toBe(true);
        cloudDisconnectCalls.push({
          personId: String(parsedBody.personId),
          phoneNumber: typeof parsedBody.phoneNumber === "string" ? parsedBody.phoneNumber : undefined,
          cloudConnectionId: typeof parsedBody.cloudConnectionId === "string" ? parsedBody.cloudConnectionId : undefined,
        });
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
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://api-staging.eliza.app",
        NETWORK_ROUTE_POLICY: "eliza",
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
        { id: "career:nyc", matchingEnabled: true },
      ],
    });
    await service.start();
  });

  afterAll(async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  });

  test("refreshDueContinuousGoogleSources skips backed-off failing sources in SQL instead of starving healthy accounts", async () => {
    const failing1 = await createJoinedConnectedUser("+12125550201", "FailOne");
    const failing2 = await createJoinedConnectedUser("+12125550202", "FailTwo");
    const healthy = await createJoinedConnectedUser("+12125550203", "HealthyThree");

    // Make the two failing sources oldest so they fill a limit=2 window first.
    await sql`update platform.connected_sources set last_synced_at = null where person_id in (${failing1.person.id}::uuid, ${failing2.person.id}::uuid)`;
    await sql`update platform.connected_sources set last_synced_at = ${new Date(clock.now() - 48 * HOUR)} where person_id = ${healthy.person.id}::uuid`;

    scanModeByPerson.set(failing1.person.id, "error_503");
    scanModeByPerson.set(failing2.person.id, "error_503");
    scanModeByPerson.set(healthy.person.id, "ok");

    clock.advance(MINUTE);
    const firstPass = await service.connectedSources.refreshDueContinuousGoogleSources({ limit: 2 });
    expect(firstPass).toEqual({ scanned: 2, staged: 0 });

    // Transient 503 must keep both sources connected (not revoked), while placing them in backoff.
    expect((await service.connectedSources.listSources(failing1.person.id)).map(s => s.status)).toEqual(["connected"]);
    expect((await service.connectedSources.listSources(failing2.person.id)).map(s => s.status)).toEqual(["connected"]);

    // Second pass 1 minute later (still within 15m backoff) must skip the 2 backed-off rows in SQL
    // and scan the healthy 3rd user rather than starving with { scanned: 0, staged: 0 }.
    clock.advance(MINUTE);
    const secondPass = await service.connectedSources.refreshDueContinuousGoogleSources({ limit: 2 });
    expect(secondPass).toEqual({ scanned: 1, staged: 1 });

    // Clean up these 3 sources so subsequent tests have an isolated queue.
    await service.connectedSources.revokeAllForPerson(failing1.person.id);
    await service.connectedSources.revokeAllForPerson(failing2.person.id);
    await service.connectedSources.revokeAllForPerson(healthy.person.id);
  });

  test("refreshDueContinuousGoogleSources revokes sources whose upstream Google authorization was denied (403)", async () => {
    const revokedUpstream = await createJoinedConnectedUser("+12125550204", "RevokedUser");
    await sql`update platform.connected_sources set last_synced_at = null where person_id = ${revokedUpstream.person.id}::uuid`;
    scanModeByPerson.set(revokedUpstream.person.id, "error_403");

    clock.advance(MINUTE);
    const pass1 = await service.connectedSources.refreshDueContinuousGoogleSources({ limit: 5 });
    expect(pass1).toEqual({ scanned: 1, staged: 0 });
    expect(await service.connectedSources.listSources(revokedUpstream.person.id)).toEqual([]);

    // Even after backoff window passes, the revoked source is no longer polled.
    const callsBefore = cloudScanCalls.filter(id => id === revokedUpstream.person.id).length;
    clock.advance(2 * HOUR);
    const pass2 = await service.connectedSources.refreshDueContinuousGoogleSources({ limit: 5 });
    expect(pass2).toEqual({ scanned: 0, staged: 0 });
    expect(cloudScanCalls.filter(id => id === revokedUpstream.person.id).length).toBe(callsBefore);
  });

  test("account erasure (DELETE EVERYTHING) notifies Cloud Google disconnect and purges derived suggestion batches/facets", async () => {
    const phone = "+12125550205";
    const { person, membership, connId } = await createJoinedConnectedUser(phone, "EraseUser");

    const facetsBefore = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ id: string }[]>`select id from network.facets where app_id = 'ntwrk' and member_id = ${membership.memberId} and id like 'source-suggestion:%'`;
    });
    expect(facetsBefore.length).toBeGreaterThan(0);

    const callsBefore = cloudDisconnectCalls.length;
    const erased = await service.accounts.deleteAll({ e164: phone, personId: person.id });
    expect(erased).toBe(true);

    const newDisconnects = cloudDisconnectCalls.slice(callsBefore);
    expect(newDisconnects.some(c =>
      c.personId === person.id
      && c.phoneNumber === phone
      && c.cloudConnectionId === connId,
    )).toBe(true);

    const remainingSources = await sql`select id from platform.connected_sources where person_id = ${person.id}::uuid`;
    expect(remainingSources).toHaveLength(0);

    const remainingBatches = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ id: string }[]>`select id from platform.profile_suggestion_batches where person_id = ${person.id}::uuid and app_id = 'ntwrk'`;
    });
    expect(remainingBatches).toHaveLength(0);

    const facetsAfter = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ id: string }[]>`select id from network.facets where app_id = 'ntwrk' and member_id = ${membership.memberId} and id like 'source-suggestion:%'`;
    });
    expect(facetsAfter).toHaveLength(0);
  });

  test("staff ban revokes connected Google sources, notifies Cloud disconnect, purges derived facets, and stops background refresh", async () => {
    const phone = "+12125550206";
    const { person, membership, connId, rt } = await createJoinedConnectedUser(phone, "BannedUser");

    const callsBefore = cloudDisconnectCalls.length;
    const res = await service.ban(safetyAdmin, rt, membership.memberId as MemberId, "person", "policy violation");
    expect(res.ok).toBe(true);

    const newDisconnects = cloudDisconnectCalls.slice(callsBefore);
    expect(newDisconnects.some(c =>
      c.personId === person.id
      && c.phoneNumber === phone
      && c.cloudConnectionId === connId,
    )).toBe(true);

    expect(await service.connectedSources.listSources(person.id)).toEqual([]);

    const facetsAfter = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ id: string }[]>`select id from network.facets where app_id = 'ntwrk' and member_id = ${membership.memberId} and id like 'source-suggestion:%'`;
    });
    expect(facetsAfter).toHaveLength(0);

    clock.advance(25 * HOUR);
    const refreshAfterBan = await service.connectedSources.refreshDueContinuousGoogleSources({ limit: 5 });
    expect(refreshAfterBan).toEqual({ scanned: 0, staged: 0 });
  });
});
