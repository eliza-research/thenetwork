import { createHash, randomUUID } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";
import type { Clock } from "@thenetwork/core";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { RELAY_PATH, type NetworkRouteAuthorityV1 } from "@thenetwork/core/svc/contract";
import { svcSign } from "@thenetwork/core/svc/svc-auth";
import type { Accounts } from "@thenetwork/platform/accounts";
import type { AppId } from "@thenetwork/platform/apps";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { PHOTO_RELAY_TEXT, type PhotoRelayAnswer } from "../service/photoRelayFlow.ts";
import {
  RELAY_MAX_BODY_BYTES,
  createRelayClefCache,
  relayClassifierFromEnv,
  relayEndpoint,
  type RelayClefCacheOptions,
  type RelayEndpointDeps,
} from "../service/relay-endpoint.ts";
import {
  networkRoutePolicy,
  routeEnvelopeAllowed,
  sameNetworkAuthority,
  type NetworkRoutePolicy,
} from "../service/route-authority.ts";
import type { NetworkRuntime } from "../service/runtime.ts";

const NOW_MS = Date.UTC(2026, 9, 17, 12, 0, 0);
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const UTF8_32B_SECRET = "é".repeat(16);
const UTF8_30B_SECRET = "é".repeat(15);

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

function makeRouteAuthority(overrides: Partial<NetworkRouteAuthorityV1> = {}): NetworkRouteAuthorityV1 {
  return {
    version: 1,
    routeId: "relay-endpoint-hardening",
    generation: "gen-1",
    audience: "network-relay-hardening",
    realmId: "staging-realm",
    ...overrides,
  };
}

function makeAsyncRevokedProxy<T extends object>(seed: T): T {
  const rev = Proxy.revocable(seed, {
    get(_target, prop) {
      if (prop === "then") {
        rev.revoke();
        return undefined;
      }
      return undefined;
    },
  });
  return rev.proxy;
}

interface MockRelayFixtureOptions {
  sql?: SQL;
  now?: () => number;
  secret?: string | undefined;
  routePolicy?: NetworkRoutePolicy;
  byPhoneHash?: (hash: string) => Promise<unknown>;
  activeMembership?: (app: unknown, who: unknown) => Promise<unknown>;
  runtime?: NetworkRuntime | undefined;
  runtimeOfMember?: (app: AppId, memberId: string) => Promise<NetworkRuntime | undefined>;
  photoRequest?: RelayEndpointDeps["photoRequest"];
}

function makeMockRuntime(
  sql: SQL,
  app: AppId = "friendship",
  overrides: Partial<NetworkRuntime> = {},
): NetworkRuntime {
  const unit: { completeAction: ((tx: SQL) => Promise<void>) | undefined } = {
    completeAction: undefined,
  };
  const baseNet = {
    relayMatch: () => null,
    relayCancelSwap: () => {},
    exportState: () => ({ opps: [], relay: { log: [], threads: [] } }),
    memberList: () => [],
    relayRequest: async () => ({ decision: "unnamed" as const, reason: "" }),
  };
  return {
    app: { id: app } as unknown as NetworkRuntime["app"],
    unit: unit as unknown as NetworkRuntime["unit"],
    scoped: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> =>
      sql.begin(async (tx) => {
        await tx`select set_config('app.app_id',${app},true)`;
        return fn(tx);
      }),
    readState: async <T>(fn: (net: typeof baseNet) => T): Promise<T> => fn(baseNet),
    unitOfWork: async <T>(fn: (net: typeof baseNet) => Promise<T> | T): Promise<T> => {
      unit.completeAction = undefined;
      const out = await fn(baseNet);
      const complete = unit.completeAction as ((tx: SQL) => Promise<void>) | undefined;
      unit.completeAction = undefined;
      if (complete) {
        await sql.begin(async (tx) => {
          await complete(tx);
        });
      }
      return out;
    },
    projectRecordedAges: async () => {},
    relayParties: async () => undefined,
    addressOf: () => undefined,
    ...overrides,
  } as unknown as NetworkRuntime;
}

function makeRelayDeps(opts: MockRelayFixtureOptions = {}): RelayEndpointDeps {
  const emptySql = Object.assign(
    (() => Promise.resolve([])) as unknown as SQL,
    {
      begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => fn(emptySql),
    },
  );
  const sql = opts.sql ?? emptySql;
  const clock: Clock = { now: opts.now ?? (() => NOW_MS) };
  const rt = "runtime" in opts ? opts.runtime : makeMockRuntime(sql);
  const accounts = {
    byPhoneHash:
      opts.byPhoneHash ??
      (async () => ({
        person: { id: "11111111-1111-4111-8111-111111111111" },
        e164: "+12125550101",
      })),
    activeMembership:
      opts.activeMembership ??
      (async () => ({
        person: { id: "11111111-1111-4111-8111-111111111111" },
        membership: { memberId: "member-1" },
      })),
  } as unknown as Accounts;
  return {
    sql,
    clock,
    secret: "secret" in opts ? opts.secret : UTF8_32B_SECRET,
    ...(opts.routePolicy !== undefined ? { routePolicy: opts.routePolicy } : {}),
    accounts,
    photoRequest: opts.photoRequest ?? (async () => undefined),
    runtimeFor: () => rt,
    ...(opts.runtimeOfMember ? { runtimeOfMember: opts.runtimeOfMember } : {}),
    hookFor: () => async () => ({ flags: [], block: [] }),
  };
}

describe("route-authority and relay-endpoint hardening", () => {
  test("networkRoutePolicy, sameNetworkAuthority, and routeEnvelopeAllowed return frozen policies, prevent getter TOCTOU and proxy traps, and enforce safe-integer epoch bounds", () => {
    const authority = makeRouteAuthority();
    const policyJson = JSON.stringify({
      authority,
      admitUntil: 1_000,
      drainUntil: 2_000,
    });
    const parsedPolicy = networkRoutePolicy({
      PLATFORM_ENV: "staging",
      NETWORK_ROUTE_AUTHORITY_POLICY: policyJson,
    });
    expect(parsedPolicy).toEqual({
      authority,
      admitUntil: 1_000,
      drainUntil: 2_000,
    });
    expect(Object.isFrozen(parsedPolicy)).toBe(true);
    expect(Object.isFrozen(parsedPolicy?.authority)).toBe(true);
    expect(networkRoutePolicy({})).toBeUndefined();

    const revokedEnv = Proxy.revocable(
      { PLATFORM_ENV: "staging", NETWORK_ROUTE_AUTHORITY_POLICY: policyJson },
      {},
    );
    revokedEnv.revoke();
    const throwingEnv: Record<string, string | undefined> = {};
    Object.defineProperty(throwingEnv, "NETWORK_ROUTE_AUTHORITY_POLICY", {
      enumerable: true,
      get() {
        throw new Error("env_getter_trap");
      },
    });
    for (const badEnv of [
      null,
      undefined,
      revokedEnv.proxy,
      throwingEnv,
      { PLATFORM_ENV: "staging", NETWORK_ROUTE_AUTHORITY_POLICY: 123 as unknown as string },
      {
        PLATFORM_ENV: "staging",
        NETWORK_ROUTE_AUTHORITY_POLICY: `{"__proto__":{"polluted":true},"authority":${JSON.stringify(authority)},"admitUntil":1000,"drainUntil":2000}`,
      },
      {
        PLATFORM_ENV: "staging",
        NETWORK_ROUTE_AUTHORITY_POLICY: JSON.stringify({
          authority,
          admitUntil: 1_000,
          drainUntil: MAX_EPOCH_MS + 1,
        }),
      },
    ]) {
      expect(() => networkRoutePolicy(badEnv as Record<string, string | undefined>)).toThrow();
    }

    let getterReads = 0;
    const toctouAuthority: Record<string, unknown> = {
      version: 1,
      generation: authority.generation,
      audience: authority.audience,
      realmId: authority.realmId,
    };
    Object.defineProperty(toctouAuthority, "routeId", {
      enumerable: true,
      get() {
        getterReads += 1;
        return getterReads === 1 ? authority.routeId : "evil-mutated-route";
      },
    });

    const symbolAuthority: Record<PropertyKey, unknown> = { ...authority };
    symbolAuthority[Symbol("extra")] = "hidden";
    const nonPlainAuthority = Object.assign(Object.create({ inherited: true }), authority);
    const revokedAuthority = Proxy.revocable({ ...authority }, {});
    revokedAuthority.revoke();
    const trappingAuthority = new Proxy(
      { ...authority },
      {
        ownKeys() {
          throw new Error("own_keys_trap");
        },
      },
    );

    expect(sameNetworkAuthority(authority, authority)).toBe(true);
    for (const badCandidate of [
      toctouAuthority,
      symbolAuthority,
      nonPlainAuthority,
      revokedAuthority.proxy,
      trappingAuthority,
    ]) {
      expect(sameNetworkAuthority(badCandidate, authority)).toBe(false);
      expect(sameNetworkAuthority(authority, badCandidate as unknown as NetworkRouteAuthorityV1)).toBe(false);
    }
    expect(sameNetworkAuthority(authority, null as unknown as NetworkRouteAuthorityV1)).toBe(false);
    expect(getterReads).toBe(0);

    expect(routeEnvelopeAllowed(parsedPolicy, authority, 0)).toBe(true);
    expect(routeEnvelopeAllowed(parsedPolicy, authority, 1_999)).toBe(true);
    expect(routeEnvelopeAllowed(parsedPolicy, authority, 2_000)).toBe(false);
    expect(routeEnvelopeAllowed(undefined, undefined, 0)).toBe(true);
    expect(routeEnvelopeAllowed(undefined, authority, 0)).toBe(false);

    for (const badNow of [-1_000, Number.NEGATIVE_INFINITY, Number.NaN, 1_999.5, MAX_EPOCH_MS + 1]) {
      expect(routeEnvelopeAllowed(parsedPolicy, authority, badNow)).toBe(false);
      expect(routeEnvelopeAllowed(undefined, undefined, badNow)).toBe(false);
    }

    const revokedPolicy = Proxy.revocable({ ...parsedPolicy! }, {});
    revokedPolicy.revoke();
    for (const badPolicy of [
      revokedPolicy.proxy,
      { authority, admitUntil: 0, drainUntil: 2_000 },
      { authority, admitUntil: 3_000, drainUntil: 2_000 },
      { authority, admitUntil: 1_000, drainUntil: Number.POSITIVE_INFINITY },
      { authority, admitUntil: 1_000, drainUntil: MAX_EPOCH_MS + 1 },
      { authority, admitUntil: 1_000, drainUntil: 2_000, extra: true },
      { authority: toctouAuthority, admitUntil: 1_000, drainUntil: 2_000 },
    ]) {
      expect(routeEnvelopeAllowed(badPolicy as unknown as NetworkRoutePolicy, authority, 1_500)).toBe(false);
    }
    expect(getterReads).toBe(0);
  });

  test("createRelayClefCache and relayClassifierFromEnv validate option and env bounds and fail closed on non-finite or throwing clocks", async () => {
    const revokedOpts = Proxy.revocable({}, {});
    revokedOpts.revoke();
    const getterOpts: Record<string, unknown> = {};
    Object.defineProperty(getterOpts, "maxEntries", {
      enumerable: true,
      get() {
        throw new Error("opts_getter_trap");
      },
    });

    for (const badOpts of [
      null,
      [],
      revokedOpts.proxy,
      getterOpts,
      { maxEntries: Number.NaN },
      { maxEntries: -1 },
      { maxEntries: 1.5 },
      { maxEntries: Number.POSITIVE_INFINITY },
      { ttlMs: Number.NaN },
      { ttlMs: -1 },
      { ttlMs: Number.POSITIVE_INFINITY },
      { now: "not-a-fn" },
    ]) {
      expect(() => createRelayClefCache(badOpts as unknown as RelayClefCacheOptions)).toThrow();
    }

    const revokedClassifierEnv = Proxy.revocable({}, {});
    revokedClassifierEnv.revoke();
    expect(() =>
      relayClassifierFromEnv(revokedClassifierEnv.proxy as Record<string, string | undefined>, () => {}),
    ).toThrow();
    expect(() =>
      relayClassifierFromEnv(
        { CLOUDFLARE_AI_TOKEN: "tok", CLOUDFLARE_ACCOUNT_ID: "acct" },
        () => {},
        undefined,
        { maxEntries: Number.NaN },
      ),
    ).toThrow();

    const zeroCap = createRelayClefCache({ maxEntries: 0, ttlMs: 60_000, now: () => 1_000 });
    zeroCap.record("k1", { answers: {} });
    expect(zeroCap.size).toBe(0);
    expect(zeroCap.answers("k1")).toBeUndefined();

    const zeroTtl = createRelayClefCache({ maxEntries: 10, ttlMs: 0, now: () => 1_000 });
    zeroTtl.record("k1", { answers: {} });
    expect(zeroTtl.size).toBe(0);
    expect(zeroTtl.answers("k1")).toBeUndefined();

    let clockNow = 1_000;
    let shouldThrow = false;
    const cache = createRelayClefCache({
      maxEntries: 4,
      ttlMs: 60_000,
      now: () => {
        if (shouldThrow) throw new Error("clock_boom");
        return clockNow;
      },
    });
    cache.record("k1", { answers: {} });
    expect(cache.size).toBe(1);
    expect(cache.answers("k1")).toEqual({ answers: {} });

    clockNow = Number.NaN;
    expect(cache.answers("k1")).toBeUndefined();
    cache.record("k-nan", { answers: {} });
    expect(cache.size).toBe(0);

    clockNow = 2_000;
    expect(cache.answers("k-nan")).toBeUndefined();
    cache.record("k2", { answers: {} });
    expect(cache.size).toBe(1);

    shouldThrow = true;
    expect(cache.answers("k2")).toBeUndefined();
    cache.record("k-throw", { answers: {} });
    shouldThrow = false;
    expect(cache.answers("k-throw")).toBeUndefined();
  });

  test("relayEndpoint enforces exact RELAY_PATH, guards proxy-trapped dependencies and requests, rejects URL ?/# delimiters, and blocks non-plain JSON and C0/DEL control-character IDs", async () => {
    let sqlQueries = 0;
    const countingSql = Object.assign(
      (() => {
        sqlQueries += 1;
        return Promise.resolve([]);
      }) as unknown as SQL,
      {
        begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => {
          sqlQueries += 1;
          return fn(countingSql);
        },
      },
    );

    for (const wrongPath of ["/internal/relay-extra", "/internal/relay/v2", "/internal/turn", "/relay"]) {
      const body = JSON.stringify({
        channel: "blooio",
        messageId: "m-path",
        app: "friendship",
        memberId: "member-1",
        itemId: null,
        text: "tell them hi",
      });
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: wrongPath,
        id: "m-path:relay",
        body,
        nowS: Math.floor(NOW_MS / 1000),
      });
      const res = await relayEndpoint(
        makeRelayDeps({ sql: countingSql }),
        new Request(`http://localhost${wrongPath}`, { method: "POST", headers, body }),
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
    expect(sqlQueries).toBe(0);

    const revokedDeps = Proxy.revocable(makeRelayDeps({ sql: countingSql }), {});
    revokedDeps.revoke();
    const throwingSecretDeps = makeRelayDeps({ sql: countingSql });
    Object.defineProperty(throwingSecretDeps, "secret", {
      enumerable: true,
      get() {
        throw new Error("secret_trap");
      },
    });
    const invalidPolicyDeps = makeRelayDeps({
      sql: countingSql,
      routePolicy: {
        authority: makeRouteAuthority(),
        admitUntil: 5_000,
        drainUntil: 1_000,
      },
    });

    for (const badDeps of [
      null as unknown as RelayEndpointDeps,
      revokedDeps.proxy,
      throwingSecretDeps,
      invalidPolicyDeps,
    ]) {
      const res = await relayEndpoint(
        badDeps,
        new Request(`http://localhost${RELAY_PATH}`, { method: "POST", body: "{}" }),
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "unavailable" });
    }

    const validBody = JSON.stringify({
      channel: "blooio",
      messageId: "m-valid",
      app: "friendship",
      memberId: "member-1",
      itemId: null,
      text: "tell them hi",
    });
    const validHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: RELAY_PATH,
      id: "m-valid:relay",
      body: validBody,
      nowS: Math.floor(NOW_MS / 1000),
    });

    const shortSecretRes = await relayEndpoint(
      makeRelayDeps({ sql: countingSql, secret: UTF8_30B_SECRET }),
      new Request(`http://localhost${RELAY_PATH}`, {
        method: "POST",
        headers: validHeaders,
        body: validBody,
      }),
    );
    expect(shortSecretRes.status).toBe(503);
    expect(await shortSecretRes.json()).toEqual({ error: "no_secret" });

    const revokedReq = Proxy.revocable({ url: `http://localhost${RELAY_PATH}`, method: "POST" }, {});
    revokedReq.revoke();
    expect(
      (await relayEndpoint(makeRelayDeps({ sql: countingSql }), revokedReq.proxy as unknown as Request)).status,
    ).toBe(400);
    expect(
      (
        await relayEndpoint(
          makeRelayDeps({ sql: countingSql }),
          { url: "://bad-url", method: "POST", headers: new Headers() } as unknown as Request,
        )
      ).status,
    ).toBe(400);

    let sqlGetterReads = 0;
    const toctouSqlDeps = makeRelayDeps({ sql: countingSql });
    Object.defineProperty(toctouSqlDeps, "sql", {
      enumerable: true,
      get() {
        sqlGetterReads += 1;
        return sqlGetterReads === 1 ? countingSql : null;
      },
    });
    const throwingHeadersReq = new Request(`http://localhost${RELAY_PATH}`, {
      method: "POST",
      body: validBody,
    });
    Object.defineProperty(throwingHeadersReq, "headers", {
      configurable: true,
      value: {
        get() {
          throw new Error("headers_get_boom");
        },
      },
    });
    const throwingHeadersRes = await relayEndpoint(toctouSqlDeps, throwingHeadersReq);
    expect(throwingHeadersRes.status).toBe(400);
    expect(await throwingHeadersRes.json()).toEqual({ error: "invalid_request" });
    expect(sqlGetterReads).toBe(1);

    for (const suffix of ["?x=1", "?", "#frag", "#"]) {
      const res = await relayEndpoint(
        makeRelayDeps({ sql: countingSql }),
        new Request(`http://localhost${RELAY_PATH}${suffix}`, {
          method: "POST",
          headers: validHeaders,
          body: validBody,
        }),
      );
      expect(res.status).toBe(400);
    }

    expect(
      (
        await relayEndpoint(
          makeRelayDeps({ sql: countingSql }),
          new Request(`http://localhost${RELAY_PATH}`, { method: "GET" }),
        )
      ).status,
    ).toBe(405);
    expect(
      (
        await relayEndpoint(
          makeRelayDeps({ sql: countingSql }),
          new Request(`http://localhost${RELAY_PATH}`, {
            method: "POST",
            body: "x".repeat(RELAY_MAX_BODY_BYTES + 1),
          }),
        )
      ).status,
    ).toBe(413);
    expect(
      (
        await relayEndpoint(
          makeRelayDeps({ sql: countingSql }),
          new Request(`http://localhost${RELAY_PATH}`, {
            method: "POST",
            body: new Uint8Array([0xff, 0xfe]),
          }),
        )
      ).status,
    ).toBe(400);

    const protoBody = `{"__proto__":{"polluted":true},"channel":"blooio","messageId":"m-proto","app":"friendship","memberId":"member-1","itemId":null,"text":"hi"}`;
    const protoHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: RELAY_PATH,
      id: "m-proto:relay",
      body: protoBody,
      nowS: Math.floor(NOW_MS / 1000),
    });
    expect(
      (
        await relayEndpoint(
          makeRelayDeps({ sql: countingSql }),
          new Request(`http://localhost${RELAY_PATH}`, {
            method: "POST",
            headers: protoHeaders,
            body: protoBody,
          }),
        )
      ).status,
    ).toBe(400);

    for (const badPayload of [
      { messageId: "msg\u001b[31m", memberId: "member-1", itemId: null },
      { messageId: "msg\u007f", memberId: "member-1", itemId: null },
      { messageId: "msg\t1", memberId: "member-1", itemId: null },
      { messageId: "msg-ok", memberId: "member\u001f1", itemId: null },
      { messageId: "msg-ok", memberId: "member-1", itemId: "item\u00081" },
      { messageId: "msg-ok", memberId: "member-1", itemId: "item\u007f1" },
    ]) {
      const body = JSON.stringify({
        channel: "blooio",
        messageId: badPayload.messageId,
        app: "friendship",
        memberId: badPayload.memberId,
        itemId: badPayload.itemId,
        text: "tell them hi",
      });
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: RELAY_PATH,
        id: `${badPayload.messageId}:relay`,
        body,
        nowS: Math.floor(NOW_MS / 1000),
      });
      const res = await relayEndpoint(
        makeRelayDeps({ sql: countingSql }),
        new Request(`http://localhost${RELAY_PATH}`, { method: "POST", headers, body }),
      );
      expect(res.status).toBe(400);
    }
    expect(sqlQueries).toBe(0);
  });

  test("relayEndpoint blocks cross-realm turns when routePolicy is undefined and fails closed on proxy-trapped bindings, non-array activeItems, corrupted receipts, and malformed photo answers", async () => {
    const isolatedAuthority = makeRouteAuthority();
    let storedTurnAuthority: unknown = isolatedAuthority;
    let storedActiveItems: unknown = [];
    let storedReceipts: Record<string, unknown> = {};
    let phoneLookups = 0;

    const fakeSql = Object.assign(
      ((strings: TemplateStringsArray) => {
        const q = strings.join(" ");
        if (q.includes("from platform.inbound")) {
          return Promise.resolve([
            {
              status: "done",
              sender_hash: "sender-h1",
              response: {
                outcome: "open",
                app: "friendship",
                memberId: "member-1",
                context: { activeItems: storedActiveItems },
              },
              network_authority: storedTurnAuthority,
              action_receipts: storedReceipts,
            },
          ]);
        }
        if (q.includes("from network.messages")) {
          return Promise.resolve([{ body: "just checking weather" }]);
        }
        if (q.includes("update platform.inbound")) {
          return Promise.resolve([{ id: "msg:blooio:m-cross" }]);
        }
        return Promise.resolve([]);
      }) as unknown as SQL,
      {
        begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => fn(fakeSql),
      },
    );

    let byPhoneFactory: () => unknown = () => ({
      person: { id: "11111111-1111-4111-8111-111111111111" },
      e164: "+12125550101",
    });

    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        relayEndpoint(
          makeRelayDeps({
            sql: fakeSql,
            byPhoneHash: async () => {
              phoneLookups += 1;
              return byPhoneFactory();
            },
          }),
          req,
        ),
    });
    onTestFinished(async () => {
      await server.stop(true);
    });

    const postRelay = async (payload: Record<string, unknown>) => {
      const body = JSON.stringify(payload);
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: RELAY_PATH,
        id: `${String(payload.messageId)}:relay`,
        body,
        nowS: Math.floor(NOW_MS / 1000),
      });
      return fetch(new URL(RELAY_PATH, server.url), {
        method: "POST",
        headers,
        body,
      });
    };

    const crossRealmRes = await postRelay({
      channel: "blooio",
      messageId: "m-cross",
      app: "friendship",
      memberId: "member-1",
      itemId: null,
      text: "just checking weather",
    });
    expect(crossRealmRes.status).toBe(403);
    expect(await crossRealmRes.json()).toEqual({ error: "route_authority_invalid", retryable: false });
    expect(phoneLookups).toBe(0);

    storedTurnAuthority = null;
    for (const badWhoFactory of [
      () => makeAsyncRevokedProxy({ person: { id: "p1" }, e164: "+12125550101" }),
      () => ({ person: null, e164: "+12125550101" }),
      () => ({ person: { id: "" }, e164: "+12125550101" }),
      () => {
        throw new Error("accounts_boom");
      },
    ]) {
      byPhoneFactory = badWhoFactory;
      const res = await postRelay({
        channel: "blooio",
        messageId: "m-cross",
        app: "friendship",
        memberId: "member-1",
        itemId: null,
        text: "just checking weather",
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "membership_unavailable", retryable: false });
    }

    byPhoneFactory = () => ({
      person: { id: "11111111-1111-4111-8111-111111111111" },
      e164: "+12125550101",
    });
    storedActiveItems = { broken: true };
    const nonArrayItemsRes = await postRelay({
      channel: "blooio",
      messageId: "m-cross",
      app: "friendship",
      memberId: "member-1",
      itemId: "item-1",
      text: "just checking weather",
    });
    expect(nonArrayItemsRes.status).toBe(403);
    expect(await nonArrayItemsRes.json()).toEqual({ error: "relay_source_invalid", retryable: false });
    storedActiveItems = [];

    const replayPayload = {
      channel: "blooio",
      messageId: "m-cross",
      app: "friendship",
      memberId: "member-1",
      itemId: null,
      text: "just checking weather",
    };
    const replayBody = JSON.stringify(replayPayload);
    const receiptKey = sha256Hex(JSON.stringify(["msg:blooio:m-cross", RELAY_PATH, "m-cross:relay"]));
    storedReceipts = {
      [receiptKey]: {
        requestHash: sha256Hex(replayBody),
        state: "completed",
        response: null,
      },
    };
    const corruptedReceiptRes = await postRelay(replayPayload);
    expect(corruptedReceiptRes.status).toBe(409);
    expect(await corruptedReceiptRes.json()).toEqual({ error: "action_unresolved", retryable: false });

    if (pgAvailable) {
      const dbUrl = await migratedDb("relay_endpoint_isolation");
      const sql = new SQL(dbUrl);
      try {
        const personId = randomUUID();
        await sql`insert into platform.people(id,lowest_age,phone_hash) values(${personId},30,'relay-hardening-hash')`;
        await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile)
          values(${personId},'friendship','member-pg','active','Casey','{}')`;
        await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status)
          values('member-pg','friendship',${personId},'Casey',30,'nyc','active')`;

        await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,network_authority)
          values('msg:blooio:pg-isolated',${new Date(NOW_MS)},${new Date(NOW_MS)},'done','relay-hardening-hash',
          ${{ outcome: "open", app: "friendship", memberId: "member-pg", context: { activeItems: [] } }}::jsonb,
          ${isolatedAuthority}::jsonb)`;
        await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
          values('in:blooio:pg-isolated','friendship','member-pg','inbound','weather check',${new Date(NOW_MS)})`;

        const pgRuntime = makeMockRuntime(sql, "friendship");
        const isolatedBody = JSON.stringify({
          channel: "blooio",
          messageId: "pg-isolated",
          app: "friendship",
          memberId: "member-pg",
          itemId: null,
          text: "weather check",
        });
        const isolatedHeaders = await svcSign(UTF8_32B_SECRET, {
          method: "POST",
          path: RELAY_PATH,
          id: "pg-isolated:relay",
          body: isolatedBody,
          nowS: Math.floor(NOW_MS / 1000),
        });
        const pgIsolatedRes = await relayEndpoint(
          makeRelayDeps({
            sql,
            runtime: pgRuntime,
            byPhoneHash: async () => ({ person: { id: personId }, e164: "+12125550199" }),
            activeMembership: async () => ({
              person: { id: personId },
              membership: { memberId: "member-pg" },
            }),
          }),
          new Request(`http://localhost${RELAY_PATH}`, {
            method: "POST",
            headers: isolatedHeaders,
            body: isolatedBody,
          }),
        );
        expect(pgIsolatedRes.status).toBe(403);
        expect(await pgIsolatedRes.json()).toEqual({ error: "route_authority_invalid", retryable: false });
        const [isolatedRow] = await sql`select action_receipts from platform.inbound where id='msg:blooio:pg-isolated'`;
        expect(isolatedRow.action_receipts).toEqual({});

        await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response)
          values('msg:blooio:pg-photo-bad',${new Date(NOW_MS)},${new Date(NOW_MS)},'done','relay-hardening-hash',
          ${{ outcome: "open", app: "friendship", memberId: "member-pg", context: { activeItems: [] } }}::jsonb)`;
        await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
          values('in:blooio:pg-photo-bad','friendship','member-pg','inbound','send Maya a photo',${new Date(NOW_MS)})`;

        const badPhotoBody = JSON.stringify({
          channel: "blooio",
          messageId: "pg-photo-bad",
          app: "friendship",
          memberId: "member-pg",
          itemId: null,
          text: "send Maya a photo",
        });
        const badPhotoHeaders = await svcSign(UTF8_32B_SECRET, {
          method: "POST",
          path: RELAY_PATH,
          id: "pg-photo-bad:relay",
          body: badPhotoBody,
          nowS: Math.floor(NOW_MS / 1000),
        });
        const badPhotoRes = await relayEndpoint(
          makeRelayDeps({
            sql,
            runtime: pgRuntime,
            byPhoneHash: async () => ({ person: { id: personId }, e164: "+12125550199" }),
            activeMembership: async () => ({
              person: { id: personId },
              membership: { memberId: "member-pg" },
            }),
            photoRequest: async () =>
              makeAsyncRevokedProxy({
                status: "done",
                text: PHOTO_RELAY_TEXT.unavailable,
              }) as PhotoRelayAnswer,
          }),
          new Request(`http://localhost${RELAY_PATH}`, {
            method: "POST",
            headers: badPhotoHeaders,
            body: badPhotoBody,
          }),
        );
        expect(badPhotoRes.status).toBe(409);
        expect(await badPhotoRes.json()).toEqual({ error: "action_unresolved", retryable: false });
        const [badPhotoRow] = await sql`select action_receipts from platform.inbound where id='msg:blooio:pg-photo-bad'`;
        expect(Object.values(badPhotoRow.action_receipts as Record<string, { state: string }>).map((r) => r.state)).toEqual([
          "unresolved",
        ]);
      } finally {
        await sql.close();
        await dropDb(dbUrl);
      }
    }
  });

  test("relayEndpoint enforces 12-digit unix-second clock bounds, cumulative monotonic progression, and clean rollback of uncommitted processing receipts on mid-flight drain expiry", async () => {
    let sqlCalls = 0;
    const countingSql = Object.assign(
      (() => {
        sqlCalls += 1;
        return Promise.resolve([]);
      }) as unknown as SQL,
      {
        begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => {
          sqlCalls += 1;
          return fn(countingSql);
        },
      },
    );

    const payloadBody = JSON.stringify({
      channel: "blooio",
      messageId: "m-clock",
      app: "friendship",
      memberId: "member-1",
      itemId: null,
      text: "weather check",
    });

    for (const [badTick, sigNowS] of [
      [-1_000, 0],
      [NOW_MS + 0.5, Math.floor(NOW_MS / 1000)],
      [Number.NaN, Math.floor(NOW_MS / 1000)],
      [Number.POSITIVE_INFINITY, Math.floor(NOW_MS / 1000)],
      [1_000_000_000_000_000, 999_999_999_999],
    ] as const) {
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: RELAY_PATH,
        id: "m-clock:relay",
        body: payloadBody,
        nowS: sigNowS,
      });
      const res = await relayEndpoint(
        makeRelayDeps({ sql: countingSql, now: () => badTick }),
        new Request(`http://localhost${RELAY_PATH}`, {
          method: "POST",
          headers,
          body: payloadBody,
        }),
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "unavailable" });
    }

    const throwingClockHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: RELAY_PATH,
      id: "m-clock:relay",
      body: payloadBody,
      nowS: Math.floor(NOW_MS / 1000),
    });
    const throwingClockRes = await relayEndpoint(
      makeRelayDeps({
        sql: countingSql,
        now: () => {
          throw new Error("clock_fault");
        },
      }),
      new Request(`http://localhost${RELAY_PATH}`, {
        method: "POST",
        headers: throwingClockHeaders,
        body: payloadBody,
      }),
    );
    expect(throwingClockRes.status).toBe(503);
    expect(await throwingClockRes.json()).toEqual({ error: "unavailable" });

    const authority = makeRouteAuthority();
    const policy: NetworkRoutePolicy = {
      authority,
      admitUntil: NOW_MS + 30_000,
      drainUntil: NOW_MS + 60_000,
    };
    const isolatedPayload = JSON.stringify({
      channel: "blooio",
      messageId: "m-regress",
      app: "friendship",
      memberId: "member-1",
      itemId: null,
      text: "weather check",
      networkAuthority: authority,
    });
    const regressStart = policy.drainUntil + 1_000;
    const regressTicks = [regressStart, policy.drainUntil - 5_000];
    let regressIdx = 0;
    const regressHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: RELAY_PATH,
      id: "m-regress:relay",
      body: isolatedPayload,
      nowS: Math.floor(regressStart / 1000),
    });
    const regressRes = await relayEndpoint(
      makeRelayDeps({
        sql: countingSql,
        routePolicy: policy,
        now: () => regressTicks[Math.min(regressIdx++, regressTicks.length - 1)]!,
      }),
      new Request(`http://localhost${RELAY_PATH}`, {
        method: "POST",
        headers: regressHeaders,
        body: isolatedPayload,
      }),
    );
    expect(regressRes.status).toBe(503);
    expect(await regressRes.json()).toEqual({ error: "unavailable" });
    expect(sqlCalls).toBe(0);

    let mockReceipts: Record<string, unknown> = {};
    const mockTurnSql = Object.assign(
      ((strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join(" ");
        if (q.includes("from platform.inbound")) {
          return Promise.resolve([
            {
              status: "done",
              sender_hash: "h-drain",
              response: { outcome: "open", app: "friendship", memberId: "member-1", context: { activeItems: [] } },
              network_authority: authority,
              action_receipts: { ...mockReceipts },
            },
          ]);
        }
        if (q.includes("from network.messages")) {
          const idParam = String(values[1] ?? "");
          return Promise.resolve([
            { body: idParam.includes("m-share-drain") ? "send them my number" : "weather check" },
          ]);
        }
        if (q.includes("jsonb_set(action_receipts")) {
          const key = String(values[0]);
          mockReceipts = { ...mockReceipts, [key]: values[1] };
          return Promise.resolve([{ id: "msg:blooio:m-drain" }]);
        }
        if (q.includes("action_receipts -")) {
          const key = String(values[0]);
          const copy = { ...mockReceipts };
          delete copy[key];
          mockReceipts = copy;
          return Promise.resolve([{ id: "msg:blooio:m-drain" }]);
        }
        return Promise.resolve([]);
      }) as unknown as SQL,
      {
        begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => fn(mockTurnSql),
      },
    );

    let drainClock = NOW_MS;
    const drainBody = JSON.stringify({
      channel: "blooio",
      messageId: "m-drain",
      app: "friendship",
      memberId: "member-1",
      itemId: null,
      text: "weather check",
      networkAuthority: authority,
    });
    const drainHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: RELAY_PATH,
      id: "m-drain:relay",
      body: drainBody,
      nowS: Math.floor(NOW_MS / 1000),
    });
    const drainRes = await relayEndpoint(
      makeRelayDeps({
        sql: mockTurnSql,
        routePolicy: policy,
        now: () => drainClock,
        photoRequest: async () => {
          drainClock = policy.drainUntil;
          return undefined;
        },
      }),
      new Request(`http://localhost${RELAY_PATH}`, {
        method: "POST",
        headers: drainHeaders,
        body: drainBody,
      }),
    );
    expect(drainRes.status).toBe(403);
    expect(await drainRes.json()).toEqual({ error: "route_authority_invalid", retryable: false });
    expect(mockReceipts).toEqual({});

    drainClock = NOW_MS;
    const shareDrainBody = JSON.stringify({
      channel: "blooio",
      messageId: "m-share-drain",
      app: "friendship",
      memberId: "member-1",
      itemId: null,
      text: "send them my number",
      networkAuthority: authority,
    });
    const shareDrainHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: RELAY_PATH,
      id: "m-share-drain:relay",
      body: shareDrainBody,
      nowS: Math.floor(NOW_MS / 1000),
    });
    const shareDrainRes = await relayEndpoint(
      makeRelayDeps({
        sql: mockTurnSql,
        routePolicy: policy,
        now: () => drainClock,
        photoRequest: async ({ finish }) => {
          const answer: PhotoRelayAnswer = { status: "done", text: PHOTO_RELAY_TEXT.withdrawn };
          await mockTurnSql.begin(async (tx) => {
            const settle = await finish(tx);
            await settle(answer);
          });
          drainClock = policy.drainUntil;
          return answer;
        },
      }),
      new Request(`http://localhost${RELAY_PATH}`, {
        method: "POST",
        headers: shareDrainHeaders,
        body: shareDrainBody,
      }),
    );
    expect(shareDrainRes.status).toBe(403);
    expect(await shareDrainRes.json()).toEqual({ error: "route_authority_invalid", retryable: false });
    expect(Object.values(mockReceipts as Record<string, { state: string }>).map((r) => r.state)).toEqual([
      "unresolved",
    ]);

    if (pgAvailable) {
      const dbUrl = await migratedDb("relay_endpoint_clock_drain");
      const sql = new SQL(dbUrl);
      try {
        const personId = randomUUID();
        await sql`insert into platform.people(id,lowest_age,phone_hash) values(${personId},30,'relay-drain-hash')`;
        await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile)
          values(${personId},'friendship','member-drain','active','Dana','{}')`;
        await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status)
          values('member-drain','friendship',${personId},'Dana',30,'nyc','active')`;

        await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,network_authority)
          values('msg:blooio:pg-drain',${new Date(NOW_MS)},${new Date(NOW_MS)},'done','relay-drain-hash',
          ${{ outcome: "open", app: "friendship", memberId: "member-drain", context: { activeItems: [] } }}::jsonb,
          ${authority}::jsonb)`;
        await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
          values('in:blooio:pg-drain','friendship','member-drain','inbound','weather check',${new Date(NOW_MS)})`;

        await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,network_authority)
          values('msg:blooio:pg-ok',${new Date(NOW_MS)},${new Date(NOW_MS)},'done','relay-drain-hash',
          ${{ outcome: "open", app: "friendship", memberId: "member-drain", context: { activeItems: [] } }}::jsonb,
          ${authority}::jsonb)`;
        await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
          values('in:blooio:pg-ok','friendship','member-drain','inbound','weather check',${new Date(NOW_MS)})`;

        let pgNow = NOW_MS;
        const pgRuntime = makeMockRuntime(sql, "friendship");
        const okBody = JSON.stringify({
          channel: "blooio",
          messageId: "pg-ok",
          app: "friendship",
          memberId: "member-drain",
          itemId: null,
          text: "weather check",
          networkAuthority: authority,
        });
        const okHeaders = await svcSign(UTF8_32B_SECRET, {
          method: "POST",
          path: RELAY_PATH,
          id: "pg-ok:relay",
          body: okBody,
          nowS: Math.floor(pgNow / 1000),
        });
        const makePgDeps = (photoRequest?: RelayEndpointDeps["photoRequest"]) =>
          makeRelayDeps({
            sql,
            routePolicy: policy,
            now: () => pgNow,
            runtime: pgRuntime,
            byPhoneHash: async () => ({ person: { id: personId }, e164: "+12125550188" }),
            activeMembership: async () => ({
              person: { id: personId },
              membership: { memberId: "member-drain" },
            }),
            ...(photoRequest ? { photoRequest } : {}),
          });

        const firstOk = await relayEndpoint(
          makePgDeps(),
          new Request(`http://localhost${RELAY_PATH}`, {
            method: "POST",
            headers: okHeaders,
            body: okBody,
          }),
        );
        expect(firstOk.status).toBe(200);
        expect(await firstOk.json()).toEqual({
          decision: "none",
          senderNotice: "",
          delivered: false,
          replayed: false,
        });

        const replayOk = await relayEndpoint(
          makePgDeps(),
          new Request(`http://localhost${RELAY_PATH}`, {
            method: "POST",
            headers: okHeaders,
            body: okBody,
          }),
        );
        expect(replayOk.status).toBe(200);
        expect(await replayOk.json()).toEqual({
          decision: "none",
          senderNotice: "",
          delivered: false,
          replayed: true,
        });

        const pgDrainBody = JSON.stringify({
          channel: "blooio",
          messageId: "pg-drain",
          app: "friendship",
          memberId: "member-drain",
          itemId: null,
          text: "weather check",
          networkAuthority: authority,
        });
        const pgDrainHeaders = await svcSign(UTF8_32B_SECRET, {
          method: "POST",
          path: RELAY_PATH,
          id: "pg-drain:relay",
          body: pgDrainBody,
          nowS: Math.floor(pgNow / 1000),
        });
        const pgDrainRes = await relayEndpoint(
          makePgDeps(async () => {
            pgNow = policy.drainUntil;
            return undefined;
          }),
          new Request(`http://localhost${RELAY_PATH}`, {
            method: "POST",
            headers: pgDrainHeaders,
            body: pgDrainBody,
          }),
        );
        expect(pgDrainRes.status).toBe(403);
        expect(await pgDrainRes.json()).toEqual({ error: "route_authority_invalid", retryable: false });

        const [pgDrainRow] = await sql`select action_receipts from platform.inbound where id='msg:blooio:pg-drain'`;
        expect(pgDrainRow.action_receipts).toEqual({});
      } finally {
        await sql.close();
        await dropDb(dbUrl);
      }
    }
  });
});
