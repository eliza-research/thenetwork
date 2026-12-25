import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { HOUR, MINUTE, publicAppId, SimClock, type AppId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("connected sources: verify Google OAuth before persisting connected status & propagate auto-saved facts", () => {
  const secret = "synthetic-google-complete-verify-secret-2026-test";
  const clock = new SimClock(Date.UTC(2026, 11, 2, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;
  let scanMode: "deny_403" | "bad_sig" | "ok" = "deny_403";
  const verifiedConnId = "22222222-3333-4444-8555-666666666666";
  const spoofedConnId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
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
      messageId: `gcv-${++seq}`,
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
    return res.json() as Promise<{ outcome: string }>;
  };

  beforeAll(async () => {
    url = await migratedDb("google_complete_verify");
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
        if (scanMode === "deny_403") {
          return Response.json({ error: "not_authorized" }, { status: 403 });
        }
        const nowMs = clock.now();
        const responsePayload = {
          version: 1 as const,
          purpose: "network-profile-learning-scan-v1" as const,
          requestSha256: createHash("sha256").update(rawBody).digest("hex"),
          requestNonce: String(parsedBody.requestNonce),
          userId: "cloud-user-2",
          organizationId: "cloud-org-2",
          personId: String(parsedBody.personId),
          app: String(parsedBody.app),
          chatId: "shared-agent-chat-2",
          connectionId: verifiedConnId,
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
                connectionId: verifiedConnId,
                source: "google_calendar",
                observedAt: nowMs - 2 * HOUR,
                kind: "interest",
                value: "Thursday evening bouldering club",
                tags: ["bouldering", "climbing"],
                confidence: 0.91,
                scope: "matchable",
              },
            ],
          },
        };
        const resBody = JSON.stringify(responsePayload);
        const signingSecret = scanMode === "bad_sig" ? "wrong-secret-for-tamper-test-2026-0123456789" : secret;
        const resSig = await svcSign(signingSecret, {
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
        NETWORK_CALENDAR_FREE_BUSY_ORIGIN: "https://api-staging.eliza.app",
        NETWORK_CALENDAR_FREE_BUSY_SECRET: "synthetic-calendar-free-busy-secret-2026",
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
      ],
      devMatching: ["ntwrk:nyc", "friendship:nyc", "love:nyc"],
    });
    await service.start();
  }, 60_000);

  afterAll(async () => {
    if (service) await service.close();
    if (sql) await sql.end();
    if (url) await dropDb(url);
  });

  test("complete and sync do not persist connected status or spoofed connectionId when Cloud rejects or signature fails, and auto-save triggers onFactsAccepted", async () => {
    const phone = "+12125550791";
    const host = "friends.help";
    const apiReq = (method: string, path: string, body?: unknown, cookie?: string) =>
      service.publicFetch(new Request(`https://${host}${path}`, {
        method,
        headers: {
          host,
          ...(method === "POST" ? { "content-type": "application/json", origin: `https://${host}` } : {}),
          ...(cookie ? { cookie } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      }));

    // Join friendship + love so cross-lane shared profile sync can be observed
    await sendTurn(phone, "join friends Brooklyn climber free on weeknights");
    await sendTurn(phone, "Alex, 29, New York");
    await sendTurn(phone, "join slop");
    await sendTurn(phone, "YES");

    // Sign in via OTP
    expect((await apiReq("POST", "/api/auth/otp/start", { phone }))!.status).toBe(200);
    const verify = (await apiReq("POST", "/api/auth/otp/verify", { phone, code: otpCodes.get(phone)! }))!;
    expect(verify.status).toBe(200);
    const sid = verify.headers.getSetCookie()[0]!.split(";")[0]!;
    const person = (await service.accounts.personFor(phone))!;
    expect((await service.people.getMembership(person.id, "friendship"))?.state).toBe("active");
    expect((await service.people.getMembership(person.id, "love"))?.state).toBe("active");

    // 1. /sync with arbitrary connectionId before ever connecting -> 404 not_connected, zero DB row created
    scanMode = "deny_403";
    const syncUnconnected = (await apiReq("POST", "/api/sources/google/sync", { connectionId: spoofedConnId }, sid))!;
    expect(syncUnconnected.status).toBe(404);
    const rowsAfterSync = await sql`select status, cloud_connection_id from platform.connected_sources where person_id = ${person.id}::uuid`;
    expect(rowsAfterSync).toHaveLength(0);

    // 2. /complete when Cloud returns 403 -> 403 source_authorization_denied, must NOT persist connected or spoofedConnId
    const deniedRes = (await apiReq("POST", "/api/sources/google/complete", { connectionId: spoofedConnId }, sid))!;
    expect(deniedRes.status).toBe(403);
    expect(await deniedRes.json()).toEqual({ ok: false, error: "source_authorization_denied" });
    const rowsAfterDeny = await sql`select status, cloud_connection_id from platform.connected_sources where person_id = ${person.id}::uuid`;
    expect(rowsAfterDeny).toHaveLength(0);

    // 3. /complete when Cloud returns invalid signature proof -> 502 scan_unverified, must NOT persist connected
    scanMode = "bad_sig";
    const badSigRes = (await apiReq("POST", "/api/sources/google/complete", { connectionId: spoofedConnId }, sid))!;
    expect(badSigRes.status).toBe(502);
    expect(await badSigRes.json()).toEqual({ ok: false, error: "scan_unverified" });
    const rowsAfterBadSig = await sql`select status, cloud_connection_id from platform.connected_sources where person_id = ${person.id}::uuid`;
    expect(rowsAfterBadSig).toHaveLength(0);

    // 4. Verified /complete -> 200 connected with verifiedConnId, auto-saves facet and triggers onFactsAccepted propagation
    scanMode = "ok";
    const okRes = (await apiReq("POST", "/api/sources/google/complete", { connectionId: verifiedConnId }, sid))!;
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json() as { ok: boolean; status: string; suggestionCount: number; source: { status: string } };
    expect(okJson).toMatchObject({ ok: true, status: "connected", suggestionCount: 1 });
    const [connectedRow] = await sql<{ status: string; cloud_connection_id: string | null }[]>`
      select status, cloud_connection_id from platform.connected_sources where person_id = ${person.id}::uuid and provider = 'google'`;
    expect(connectedRow).toEqual({ status: "connected", cloud_connection_id: verifiedConnId });

    // Confirm onFactsAccepted propagated the general interest to love lane
    const loveFacets = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true)`;
      return tx<{ value: string }[]>`select value from network.facets where app_id = 'love' and value ilike '%bouldering%'`;
    });
    expect(loveFacets.length).toBeGreaterThanOrEqual(1);

    // 5. Subsequent spoofed connectionId overwrite on /complete when Cloud returns 403 -> rejected, preserves verifiedConnId
    scanMode = "deny_403";
    const hijackRes = (await apiReq("POST", "/api/sources/google/complete", { connectionId: spoofedConnId }, sid))!;
    expect(hijackRes.status).toBe(403);
    const [preservedRow] = await sql<{ status: string; cloud_connection_id: string | null }[]>`
      select status, cloud_connection_id from platform.connected_sources where person_id = ${person.id}::uuid and provider = 'google'`;
    expect(preservedRow).toEqual({ status: "connected", cloud_connection_id: verifiedConnId });
  }, 60_000);
});
