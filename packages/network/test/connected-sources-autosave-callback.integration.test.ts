import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { HOUR, SimClock, type AppId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { ConnectedSourcesService } from "../service/connected-sources.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("connected-sources 1-tap auto-save invokes onFactsAccepted for cross-app profile sync", () => {
  const secret = "synthetic-autosave-onfactsaccepted-secret-2026";
  const clock = new SimClock(Date.UTC(2026, 11, 2, 16, 0, 0));
  const connId = "22222222-3333-4444-8555-666666666666";
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  const otpCodes = new Map<string, string>();
  const fakeOtp: OtpProvider = {
    name: "fake",
    async send(e164) {
      const code = "123456";
      otpCodes.set(e164, code);
      return { code };
    },
  };

  function makeSignedScanFetch(items: () => Array<Record<string, unknown>>): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      const rawBody = init?.body ? String(init.body) : "";
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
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
        const nowMs = clock.now();
        const payload = {
          version: 1 as const,
          purpose: "network-profile-learning-scan-v1" as const,
          requestSha256: createHash("sha256").update(rawBody).digest("hex"),
          requestNonce: String(parsedBody.requestNonce),
          userId: "cloud-user-autosave",
          organizationId: "cloud-org-autosave",
          personId: String(parsedBody.personId),
          app: String(parsedBody.app),
          chatId: "chat-autosave",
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
            suggestions: items(),
          },
        };
        const resBody = JSON.stringify(payload);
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
  }

  beforeAll(async () => {
    url = await migratedDb("connected_sources_autosave_cb");
    sql = new SQL(url);
    const cloudFetch = makeSignedScanFetch(() => [
      {
        connectionId: connId,
        source: "google_calendar",
        observedAt: clock.now() - 2 * HOUR,
        kind: "interest",
        value: "Thursday evening bouldering crew",
        tags: ["bouldering"],
        confidence: 0.91,
        scope: "matchable",
      },
      {
        connectionId: connId,
        source: "gmail",
        observedAt: clock.now() - 3 * HOUR,
        kind: "availability_pattern",
        value: "Usually free on Sunday mornings",
        tags: ["sunday_mornings"],
        confidence: 0.85,
        scope: "agent_private",
      },
    ]);
    service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      connectedSourcesFetch: cloudFetch,
      publicApi: {
        otp: fakeOtp,
        minStartMs: 0,
        minVerifyMs: 0,
      },
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://api-staging.eliza.app",
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
      ],
    });
    await service.start();
  });

  afterAll(async () => {
    await service?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("completeGoogleConnect triggers onFactsAccepted and propagates auto-saved Google facts to other active apps", async () => {
    const phone = "+12125550199";
    const apiReq = (host: string, method: "GET" | "POST", path: string, body?: Record<string, unknown>, cookie?: string) =>
      service.publicApi.fetch(new Request(`https://${host}${path}`, {
        method,
        headers: {
          host,
          ...(method === "POST" ? { "content-type": "application/json", origin: `https://${host}` } : {}),
          ...(cookie ? { cookie } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      }));

    expect((await apiReq("ntwrk.party", "POST", "/api/auth/otp/start", { phone }))!.status).toBe(200);
    const verify = (await apiReq("ntwrk.party", "POST", "/api/auth/otp/verify", { phone, code: otpCodes.get(phone)! }))!;
    expect(verify.status).toBe(200);
    const sid = verify.headers.getSetCookie()[0]!.split(";")[0]!;

    // Join both ntwrk and friendship before connecting Google
    expect((await apiReq("ntwrk.party", "POST", "/api/join", {
      firstName: "Alex",
      birthdate: "1991-05-12",
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    }, sid))!.status).toBe(200);
    clock.advance(HOUR);
    expect((await apiReq("friends.help", "POST", "/api/auth/otp/start", { phone }))!.status).toBe(200);
    const verifyFriends = (await apiReq("friends.help", "POST", "/api/auth/otp/verify", { phone, code: otpCodes.get(phone)! }))!;
    expect(verifyFriends.status).toBe(200);
    const sidFriends = verifyFriends.headers.getSetCookie()[0]!.split(";")[0]!;
    expect((await apiReq("friends.help", "POST", "/api/join", {
      firstName: "Alex",
      birthdate: "1991-05-12",
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
    }, sidFriends))!.status).toBe(200);

    const person = (await service.accounts.personFor(phone))!;
    const friendshipMember = (await service.people.getMembership(person.id, "friendship"))!;
    expect(friendshipMember.state).toBe("active");

    // 1-tap Connect Google on ntwrk auto-saves facts into ntwrk and must propagate them via onFactsAccepted to friendship
    const completedRes = (await apiReq("ntwrk.party", "POST", "/api/sources/google/complete", {
      connectionId: connId,
      timezone: "America/New_York",
    }, sid))!;
    expect(completedRes.status).toBe(200);
    const completed = await completedRes.json() as { ok: boolean; suggestionCount: number };
    expect(completed.ok).toBe(true);
    expect(completed.suggestionCount).toBe(2);

    const friendshipRt = service.runtimeFor("friendship")!;
    const syncedValues = await friendshipRt.scoped(async tx => {
      const rows = await tx<{ kind: string; value: string }[]>`
        select kind, value from network.facets
        where app_id = 'friendship' and member_id = ${friendshipMember.memberId} and status = 'confirmed' and valid_to is null`;
      return rows;
    });
    expect(syncedValues.some(r => r.kind === "interest" && r.value === "Thursday evening bouldering crew")).toBe(true);
    expect(syncedValues.some(r => r.kind === "availability_pattern" && r.value === "Usually free on Sunday mornings")).toBe(true);
  });

  test("ConnectedSourcesService passes auto-saved suggestion IDs to onFactsAccepted and isolates callback errors", async () => {
    const phone = "+12125550198";
    const apiReq = (method: "POST", path: string, body?: Record<string, unknown>, cookie?: string) =>
      service.publicApi.fetch(new Request(`https://ntwrk.party${path}`, {
        method,
        headers: {
          host: "ntwrk.party",
          "content-type": "application/json",
          origin: "https://ntwrk.party",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body ?? {}),
      }));

    expect((await apiReq("POST", "/api/auth/otp/start", { phone }))!.status).toBe(200);
    const verify = (await apiReq("POST", "/api/auth/otp/verify", { phone, code: otpCodes.get(phone)! }))!;
    const sid = verify.headers.getSetCookie()[0]!.split(";")[0]!;
    expect((await apiReq("POST", "/api/join", {
      firstName: "Blair",
      birthdate: "1990-08-20",
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    }, sid))!.status).toBe(200);
    const person = (await service.accounts.personFor(phone))!;

    const calls: Array<{ personId: string; app: AppId; acceptedIds: string[] }> = [];
    let shouldReturnItem = true;
    const svc = new ConnectedSourcesService({
      sql,
      now: () => clock.now(),
      env: {
        SERVICE_TURN_SECRET: secret,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://api-staging.eliza.app",
      },
      fetchImpl: makeSignedScanFetch(() => shouldReturnItem
        ? [{
            connectionId: connId,
            source: "gmail",
            observedAt: clock.now() - HOUR,
            kind: "interest",
            value: "Weekend analog film photography",
            tags: ["photography"],
            confidence: 0.9,
            scope: "matchable",
          }]
        : []),
      onFactsAccepted: async (personId, app, acceptedIds) => {
        calls.push({ personId, app, acceptedIds });
        throw new Error("downstream sync blip");
      },
    });

    const first = await svc.completeGoogleConnect({
      personId: person.id,
      e164: phone,
      app: "ntwrk",
      connectionId: connId,
      timezone: "America/New_York",
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.suggestionCount).toBe(1);
      expect(first.scanError).toBeUndefined();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]!.personId).toBe(person.id);
    expect(calls[0]!.app).toBe("ntwrk");
    expect(calls[0]!.acceptedIds).toHaveLength(1);

    // Empty scan does not invoke onFactsAccepted
    shouldReturnItem = false;
    const second = await svc.syncGoogleConnect({
      personId: person.id,
      e164: phone,
      app: "ntwrk",
      timezone: "America/New_York",
    });
    expect(second.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
