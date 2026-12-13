import { describe, expect, onTestFinished, test } from "vitest";
import {
  networkTarget,
  parseNetworkDelegation,
  parseNetworkTarget,
  type NetworkDelegation,
} from "../../core/src/svc/network-delegation.ts";
import { svcVerify } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../src/apps.ts";
import { createPublicApi, parseCookies } from "../src/api.ts";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { MemoryPeopleStore, type PeopleStore } from "../src/store.ts";
import { dropDb, migratedDb, pgAvailable } from "./pg.ts";

const VALID_SECRET = "cloud-delegation-hardening-secret-0123456789";
const NOW_MS = Date.UTC(2026, 11, 13, 8, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);

function makeValidIdentity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const target = networkTarget("slop", "canonical");
  return {
    ...target,
    version: 1,
    userId: "11111111-1111-4111-8111-111111111111",
    organizationId: "22222222-2222-4222-8222-222222222222",
    stewardUserId: "steward-owner-1",
    e164: "+12125550188",
    agentId: "personal:33333333-3333-4333-8333-333333333333",
    issuedAt: NOW_S - 10,
    expiresAt: NOW_MS + 600_000,
    ...overrides,
  };
}

async function openTestStore(name: string): Promise<PeopleStore> {
  if (process.env.REQUIRE_PG === "1") {
    expect(pgAvailable).toBe(true);
  }
  if (!pgAvailable) {
    return new MemoryPeopleStore();
  }
  const url = await migratedDb(name);
  const store = new PgPeopleStore(url);
  onTestFinished(async () => {
    await store.close();
    await dropDb(url);
  });
  return store;
}

describe("spec/cloudSignIn.md & spec/cloudAuthority.md — productionCloudDelegation & parseNetworkDelegation hardening", () => {
  test("parseNetworkDelegation fails closed without throwing RangeError on overflowing safe-integer issuedAt or now timestamps", () => {
    const target = networkTarget("slop", "canonical");
    expect(parseNetworkDelegation(makeValidIdentity(), target, NOW_MS)).toBeDefined();

    for (const badIssuedAt of [
      Number.MAX_SAFE_INTEGER,
      Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1,
      Math.floor((Number.MAX_SAFE_INTEGER - 3_600_000) / 1000) + 1,
      1_765_000_000_000_000,
      -10,
      0,
    ]) {
      expect(() =>
        parseNetworkDelegation(
          makeValidIdentity({ issuedAt: badIssuedAt, expiresAt: Number.MAX_SAFE_INTEGER }),
          target,
          NOW_MS,
        ),
      ).not.toThrow();
      expect(
        parseNetworkDelegation(
          makeValidIdentity({ issuedAt: badIssuedAt, expiresAt: Number.MAX_SAFE_INTEGER }),
          target,
          NOW_MS,
        ),
      ).toBeUndefined();
    }

    for (const badNow of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 100, -1]) {
      expect(() => parseNetworkDelegation(makeValidIdentity(), target, badNow)).not.toThrow();
      expect(parseNetworkDelegation(makeValidIdentity(), target, badNow)).toBeUndefined();
    }
  });

  test("parseNetworkDelegation rejects non-UUID personal: agentIds, control characters in stewardUserId, getter TOCTOU traps, and post-parse caller mutation", () => {
    const target = networkTarget("slop", "canonical");
    expect(Object.isFrozen(target)).toBe(true);
    const parsedTarget = parseNetworkTarget({ ...target });
    expect(parsedTarget).toBeDefined();
    expect(Object.isFrozen(parsedTarget)).toBe(true);

    for (const badAgentId of [
      "personal:------------------------------------",
      "personal:000000000000000000000000000000000000",
      "personal:33333333-3333-0333-8333-333333333333",
      "personal:33333333-3333-4333-0333-333333333333",
      "shared:33333333-3333-4333-8333-333333333333",
    ]) {
      expect(parseNetworkDelegation(makeValidIdentity({ agentId: badAgentId }), target, NOW_MS)).toBeUndefined();
    }

    for (const badSteward of ["steward\r\ninjected", "steward\u0000null", "steward\tcontrol"]) {
      expect(parseNetworkDelegation(makeValidIdentity({ stewardUserId: badSteward }), target, NOW_MS)).toBeUndefined();
    }

    const toctouPayload = makeValidIdentity();
    let reads = 0;
    Object.defineProperty(toctouPayload, "e164", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? "+12125550188" : "+19995550199";
      },
    });
    expect(parseNetworkDelegation(toctouPayload, target, NOW_MS)).toBeUndefined();

    const protoInherited = Object.assign(Object.create({ extra: true }), makeValidIdentity());
    expect(parseNetworkDelegation(protoInherited, target, NOW_MS)).toBeUndefined();

    const callerInput = makeValidIdentity();
    const parsed = parseNetworkDelegation(callerInput, target, NOW_MS);
    expect(parsed).toBeDefined();
    expect(parsed).not.toBe(callerInput);
    expect(Object.isFrozen(parsed)).toBe(true);
    callerInput.e164 = "+19995550000";
    expect(parsed!.e164).toBe("+12125550188");
  });

  test("productionCloudDelegation.validate and createPublicApi production-v1 preserve live sessions on coded 403 authority faults while revoking on explicit uncoded 403 proof denials", async () => {
    const store = await openTestStore("cloud_delegation_validate_codes");
    const phone = "+12125550188";

    let validateMode: "valid" | "authority_fault_403" | "explicit_denial_403" = "valid";
    const proof = `ensd_${"a".repeat(64)}`;

    const cloudFetch = (async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(String(input));
      const url = new URL(req.url);
      const rawBody = await req.text();
      const verified = await svcVerify(VALID_SECRET, {
        method: req.method,
        path: url.pathname,
        headers: req.headers,
        body: rawBody,
        nowS: NOW_S,
      });
      expect(verified.ok).toBe(true);
      if (url.pathname.endsWith("/exchange")) {
        return Response.json({
          ok: true,
          identity: makeValidIdentity({ e164: phone }),
          proof,
        });
      }
      if (validateMode === "authority_fault_403") {
        return Response.json({ ok: false, code: "service_authority_disabled" }, { status: 403 });
      }
      if (validateMode === "explicit_denial_403") {
        return Response.json({ ok: false, error: "invalid_proof" }, { status: 403 });
      }
      return Response.json({ ok: true, identity: makeValidIdentity({ e164: phone }) });
    }) as typeof fetch;

    const api = createPublicApi({
      store,
      now: () => NOW_MS,
      cloudAuthFetch: cloudFetch,
      turnstile: { verify: async () => true },
      env: {
        PLATFORM_ENV: "production",
        PLATFORM_HASH_KEY: "h".repeat(40),
        PLATFORM_SESSION_SECRET: "p".repeat(40),
        SERVICE_TURN_SECRET: VALID_SECRET,
        NETWORK_CLOUD_AUTH_MODE: "production-v1",
        NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: "https://cloud.eliza.app",
        NETWORK_CLOUD_AUTH_API_ORIGIN: "https://api.eliza.app",
      },
      otp: { name: "fixture", send: async () => ({ code: "123456" }) },
    });
    await api.accounts.createPerson(phone, "inbound_message", 26);

    const host = APPS.slop.domain;
    const call = async (method: string, path: string, body?: unknown, cookie?: string) =>
      (await api.fetch(
        new Request(`https://${host}${path}`, {
          method,
          headers: {
            host,
            origin: `https://${host}`,
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...(cookie ? { cookie } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      ))!;

    const startRes = await call("POST", "/api/auth/cloud/start", { returnPath: "/phone" });
    expect(startRes.status).toBe(200);
    const pendingCookie = startRes.headers.get("set-cookie")!.split(";")[0]!;
    const state = new URL((await startRes.json()).url).searchParams.get("state")!;

    const cbRes = await call(
      "GET",
      `/api/auth/cloud/callback?code=enso_${"b".repeat(64)}&state=${state}`,
      undefined,
      pendingCookie,
    );
    expect(cbRes.status).toBe(303);
    const authCookies = cbRes.headers
      .getSetCookie()
      .filter((c) => !c.startsWith("__Secure-cloud_pending="))
      .map((c) => c.split(";")[0]!)
      .join("; ");
    const sidToken = parseCookies(authCookies).get("__Host-sid")!;
    expect(sidToken).toBeDefined();

    expect((await call("GET", "/api/me", undefined, authCookies)).status).toBe(200);

    validateMode = "authority_fault_403";
    const transientRes = await call("GET", "/api/me", undefined, authCookies);
    expect(transientRes.status).toBe(503);
    expect(await api.sessions.authenticate("slop", sidToken, false)).toBeDefined();

    validateMode = "valid";
    expect((await call("GET", "/api/me", undefined, authCookies)).status).toBe(200);

    validateMode = "explicit_denial_403";
    const revokedRes = await call("GET", "/api/me", undefined, authCookies);
    expect(revokedRes.status).toBe(401);
    expect(await api.sessions.authenticate("slop", sidToken, false)).toBeUndefined();
  });

  test("productionCloudDelegation.exchange surfaces 503 sign_in_unavailable on non-object 200 JSON, missing-identity ok:true responses, and coded 403 authority faults while returning 403 sign_in_refused on explicit denials", async () => {
    const store = await openTestStore("cloud_delegation_exchange_unavailable");
    let exchangeResponseFactory: () => Response = () => Response.json(null, { status: 200 });

    const api = createPublicApi({
      store,
      now: () => NOW_MS,
      cloudAuthFetch: (async () => exchangeResponseFactory()) as typeof fetch,
      turnstile: { verify: async () => true },
      env: {
        PLATFORM_ENV: "production",
        PLATFORM_HASH_KEY: "h".repeat(40),
        PLATFORM_SESSION_SECRET: "p".repeat(40),
        SERVICE_TURN_SECRET: VALID_SECRET,
        NETWORK_CLOUD_AUTH_MODE: "production-v1",
        NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: "https://cloud.eliza.app",
        NETWORK_CLOUD_AUTH_API_ORIGIN: "https://api.eliza.app",
      },
      otp: { name: "fixture", send: async () => ({ code: "123456" }) },
    });

    const host = APPS.slop.domain;
    const attemptCallback = async () => {
      const start = (await api.fetch(
        new Request(`https://${host}/api/auth/cloud/start`, {
          method: "POST",
          headers: { host, origin: `https://${host}`, "content-type": "application/json" },
          body: JSON.stringify({ returnPath: "/phone" }),
        }),
      ))!;
      const pending = start.headers.get("set-cookie")!.split(";")[0]!;
      const state = new URL((await start.json()).url).searchParams.get("state")!;
      return (await api.fetch(
        new Request(`https://${host}/api/auth/cloud/callback?code=enso_${"c".repeat(64)}&state=${state}`, {
          headers: { host, cookie: pending },
        }),
      ))!;
    };

    for (const makeUnavailable of [
      () => Response.json(null, { status: 200 }),
      () => Response.json([], { status: 200 }),
      () => Response.json({ ok: true, identity: null, proof: `ensd_${"d".repeat(64)}` }, { status: 200 }),
      () => Response.json({ ok: false, code: "upstream_authority_fault" }, { status: 403 }),
    ]) {
      exchangeResponseFactory = makeUnavailable;
      const res = await attemptCallback();
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/phone?error=sign_in_unavailable");
    }

    for (const makeRefused of [
      () => Response.json({ ok: false, error: "invalid_grant" }, { status: 403 }),
      () =>
        Response.json(
          {
            ok: true,
            identity: makeValidIdentity({ expiresAt: NOW_MS }),
            proof: `ensd_${"e".repeat(64)}`,
          },
          { status: 200 },
        ),
    ]) {
      exchangeResponseFactory = makeRefused;
      const res = await attemptCallback();
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/phone?error=sign_in_refused");
    }
  });

  test("productionCloudDelegation rejects malformed, bare-prefix, control-char, or oversized proofs locally in validate without network I/O and enforces UTF-8 secret authority", async () => {
    expect(() =>
      productionCloudDelegation({
        secret: undefined as unknown as string,
        now: () => NOW_MS,
      }),
    ).toThrow("Cloud delegation requires the existing service authority");

    let outboundCalls = 0;
    const delegation = productionCloudDelegation({
      secret: VALID_SECRET,
      now: () => NOW_MS,
      fetch: (async () => {
        outboundCalls += 1;
        return Response.json({ ok: true, identity: makeValidIdentity() });
      }) as typeof fetch,
    });

    const validIdentity = parseNetworkDelegation(
      makeValidIdentity(),
      networkTarget("slop", "canonical"),
      NOW_MS,
    ) as NetworkDelegation;

    for (const badProof of [
      "",
      "ensd_",
      "enso_1234567890",
      "ensd_abc\ndef",
      "ensd_abc def",
      `ensd_${"x".repeat(12_000)}`,
    ]) {
      expect(await delegation.validate("slop", { identity: validIdentity, proof: badProof })).toBe("invalid");
    }
    expect(outboundCalls).toBe(0);

    const exchangeBadProofClient = productionCloudDelegation({
      secret: VALID_SECRET,
      now: () => NOW_MS,
      fetch: (async () =>
        Response.json({
          ok: true,
          identity: makeValidIdentity(),
          proof: "ensd_",
        })) as typeof fetch,
    });
    expect(await exchangeBadProofClient.exchange("slop", "code", "verifier")).toBeUndefined();

    expect(await delegation.validate("slop", { identity: validIdentity, proof: `ensd_${"f".repeat(64)}` })).toBe(
      "valid",
    );
    expect(outboundCalls).toBe(1);
  });
});
