import { createHash, randomUUID } from "node:crypto";
import { SimClock } from "@thenetwork/core";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  calendarAuthorityLifetimeMs,
  calendarCoverageMaxMs,
  calendarOwnerPath,
  calendarPreloadPath,
  calendarSchedulingPurpose,
  calendarSource,
} from "../../core/src/generated/calendarFreeBusy.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import {
  CALENDAR_SCHEDULING_MAX_BODY,
  calendarOwnerProof,
  calendarOwnerRequest,
  calendarReplyObservation,
  type CalendarOwnerRequest,
  type CalendarPreloadRequest,
  type CalendarSchedulingOwner,
} from "../../core/src/svc/calendar-scheduling.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { calendarSchedulingBridgeFromEnv } from "../service/calendar-scheduling.ts";
import { NetworkService } from "../service/service.ts";

const NOW_MS = Date.UTC(2026, 11, 13, 10, 30, 0);
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const ASCII_SECRET = "calendar-scheduling-hardening-secret-012345";
const TURN_SECRET = "calendar-scheduling-hardening-turn-secret-01";
const SAFETY_TOKEN = "calendar-scheduling-hardening-safety-token-01";
const UTF8_32B_SECRET = "é".repeat(16);
const UTF8_30B_SECRET = "é".repeat(15);

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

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

function makeOwnerRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    app: "friends",
    e164: "+12125550181",
    organizationId: "11111111-1111-4111-8111-111111111111",
    userId: "22222222-2222-4222-8222-222222222222",
    connectionId: "33333333-3333-4333-8333-333333333333",
    purpose: calendarSchedulingPurpose,
    nonce: "44444444-4444-4444-8444-444444444444",
    ...overrides,
  };
}

function makePreloadRequest(overrides: Record<string, unknown> = {}): CalendarPreloadRequest {
  return {
    app: "friends",
    personId: "55555555-5555-4555-8555-555555555555",
    memberId: "friends_66666666-6666-4666-8666-666666666666",
    purpose: calendarSchedulingPurpose,
    nonce: "77777777-7777-4777-8777-777777777777",
    coverage: { start: NOW_MS, end: NOW_MS + 3_600_000 },
    ...overrides,
  } as CalendarPreloadRequest;
}

function makeReplyPayload(
  req: CalendarPreloadRequest,
  requestSha256: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const connectionId = "88888888-8888-4888-8888-888888888888";
  return {
    app: req.app,
    personId: req.personId,
    memberId: req.memberId,
    purpose: req.purpose,
    requestSha256,
    issuedAt: NOW_MS,
    expiresAt: NOW_MS + 25_000,
    grant: {
      app: req.app,
      memberId: req.memberId,
      purpose: req.purpose,
      provider: calendarSource,
      connectionId,
      active: true,
      grantedAt: NOW_MS - 60_000,
      expiresAt: NOW_MS + 300_000,
    },
    observation: {
      app: req.app,
      memberId: req.memberId,
      purpose: req.purpose,
      provider: calendarSource,
      connectionId,
      observedAt: NOW_MS,
      coverage: { start: req.coverage.start, end: req.coverage.end },
      busy: [{ start: req.coverage.start + 60_000, end: req.coverage.start + 120_000 }],
    },
    ...overrides,
  };
}

describe("spec/calendarFreeBusy.md — calendar scheduling contract parsers and HTTP bridge hardening", () => {
  test("calendarOwnerRequest accepts case-insensitive RFC 9562 UUIDs, rejects non-plain prototypes, symbol keys, revoked proxies, throwing traps, and getter or empty-accessor descriptors without invoking getters, and returns frozen clones", () => {
    const upper = makeOwnerRequest({
      organizationId: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
      userId: "ABCDEF01-2345-4678-9ABC-DEF012345678",
      connectionId: "12345678-9ABC-4DEF-8123-456789ABCDEF",
      nonce: "FEDCBA98-7654-4321-8FED-CBA987654321",
    });
    const parsed = calendarOwnerRequest(upper);
    expect(parsed).toEqual(upper);
    expect(parsed).not.toBe(upper);
    expect(Object.isFrozen(parsed)).toBe(true);

    expect(
      calendarOwnerRequest(Object.assign(Object.create({ inherited: true }), makeOwnerRequest())),
    ).toBeUndefined();

    const withSymbol = makeOwnerRequest();
    (withSymbol as Record<symbol, unknown>)[Symbol("extra")] = 1;
    expect(calendarOwnerRequest(withSymbol)).toBeUndefined();

    let getterCalls = 0;
    const withGetter = makeOwnerRequest();
    Object.defineProperty(withGetter, "purpose", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return calendarSchedulingPurpose;
      },
    });
    expect(calendarOwnerRequest(withGetter)).toBeUndefined();
    expect(getterCalls).toBe(0);

    const emptyAccessor = makeOwnerRequest();
    Object.defineProperty(emptyAccessor, "nonce", {
      enumerable: true,
      get: undefined,
      set: undefined,
    });
    expect(calendarOwnerRequest(emptyAccessor)).toBeUndefined();

    const revoked = Proxy.revocable(makeOwnerRequest(), {});
    revoked.revoke();
    expect(() => calendarOwnerRequest(revoked.proxy)).not.toThrow();
    expect(calendarOwnerRequest(revoked.proxy)).toBeUndefined();

    for (const trapProxy of [
      new Proxy(makeOwnerRequest(), {
        getPrototypeOf() {
          throw new Error("proto_trap");
        },
      }),
      new Proxy(makeOwnerRequest(), {
        ownKeys() {
          throw new Error("own_keys_trap");
        },
      }),
      new Proxy(makeOwnerRequest(), {
        getOwnPropertyDescriptor() {
          throw new Error("descriptor_trap");
        },
      }),
    ]) {
      expect(() => calendarOwnerRequest(trapProxy)).not.toThrow();
      expect(calendarOwnerRequest(trapProxy)).toBeUndefined();
    }
  });

  test("calendarReplyObservation validates preload request, 64-hex requestSha256, and Date epoch bounds, rejects revoked proxies and getter traps across reply, grant, observation, coverage, and busy intervals without invoking getters, and returns deep-frozen evidence", () => {
    const req = makePreloadRequest({
      nonce: "AAAAAAAA-1111-4222-8333-BBBBBBBBBBBB",
    });
    const reqSha = "a".repeat(64);
    const upperConn = "CCCCCCCC-DDDD-4EEE-8FFF-111111111111";
    const validReply = makeReplyPayload(req, reqSha, {
      grant: {
        app: req.app,
        memberId: req.memberId,
        purpose: req.purpose,
        provider: calendarSource,
        connectionId: upperConn,
        active: true,
        grantedAt: NOW_MS - 60_000,
        expiresAt: NOW_MS + 300_000,
      },
      observation: {
        app: req.app,
        memberId: req.memberId,
        purpose: req.purpose,
        provider: calendarSource,
        connectionId: upperConn,
        observedAt: NOW_MS,
        coverage: { start: req.coverage.start, end: req.coverage.end },
        busy: [{ start: req.coverage.start + 60_000, end: req.coverage.start + 120_000 }],
      },
    });
    const obs = calendarReplyObservation(validReply, req, reqSha, NOW_MS);
    expect(obs).toBeDefined();
    expect(Object.isFrozen(obs)).toBe(true);
    expect(Object.isFrozen(obs!.grant)).toBe(true);
    expect(Object.isFrozen(obs!.observation)).toBe(true);
    const typedObs = obs!.observation as {
      coverage: { start: number; end: number };
      busy: readonly { start: number; end: number }[];
    };
    expect(Object.isFrozen(typedObs.coverage)).toBe(true);
    expect(Object.isFrozen(typedObs.busy)).toBe(true);
    expect(Object.isFrozen(typedObs.busy[0])).toBe(true);

    expect(() =>
      calendarReplyObservation(validReply, null as unknown as CalendarPreloadRequest, reqSha, NOW_MS),
    ).not.toThrow();
    expect(
      calendarReplyObservation(validReply, null as unknown as CalendarPreloadRequest, reqSha, NOW_MS),
    ).toBeUndefined();

    const revokedReq = Proxy.revocable(req as unknown as Record<string, unknown>, {});
    revokedReq.revoke();
    expect(() =>
      calendarReplyObservation(validReply, revokedReq.proxy as unknown as CalendarPreloadRequest, reqSha, NOW_MS),
    ).not.toThrow();
    expect(
      calendarReplyObservation(validReply, revokedReq.proxy as unknown as CalendarPreloadRequest, reqSha, NOW_MS),
    ).toBeUndefined();

    for (const badReq of [
      { ...req, app: "invalid" } as unknown as CalendarPreloadRequest,
      { ...req, personId: "" },
      { ...req, memberId: "bad member id" as CalendarPreloadRequest["memberId"] },
      { ...req, nonce: "not-a-uuid" },
      { ...req, purpose: "wrong-purpose" },
      { ...req, coverage: { start: NOW_MS, end: NOW_MS + calendarCoverageMaxMs + 1 } },
      { ...req, extra: true } as unknown as CalendarPreloadRequest,
    ]) {
      const matchingReply = makeReplyPayload(badReq, reqSha);
      expect(calendarReplyObservation(matchingReply, badReq, reqSha, NOW_MS)).toBeUndefined();
    }

    for (const badSha of ["", "not-hex", "A".repeat(64), "a".repeat(63)]) {
      expect(
        calendarReplyObservation(makeReplyPayload(req, badSha), req, badSha, NOW_MS),
      ).toBeUndefined();
    }

    const throwingSha = {
      toString() {
        throw new Error("sha_trap");
      },
    };
    expect(() =>
      calendarReplyObservation(validReply, req, throwingSha as unknown as string, NOW_MS),
    ).not.toThrow();
    expect(
      calendarReplyObservation(validReply, req, throwingSha as unknown as string, NOW_MS),
    ).toBeUndefined();

    const outOfDateNow = MAX_EPOCH_MS + 10_000;
    const outOfDateReply = makeReplyPayload(
      makePreloadRequest({ coverage: { start: outOfDateNow, end: outOfDateNow + 60_000 } }),
      reqSha,
      {
        issuedAt: outOfDateNow,
        expiresAt: outOfDateNow + 20_000,
      },
    );
    expect(() =>
      calendarReplyObservation(
        outOfDateReply,
        makePreloadRequest({ coverage: { start: outOfDateNow, end: outOfDateNow + 60_000 } }),
        reqSha,
        outOfDateNow,
      ),
    ).not.toThrow();
    expect(
      calendarReplyObservation(
        outOfDateReply,
        makePreloadRequest({ coverage: { start: outOfDateNow, end: outOfDateNow + 60_000 } }),
        reqSha,
        outOfDateNow,
      ),
    ).toBeUndefined();
    expect(() => calendarReplyObservation(validReply, req, reqSha, Number.MAX_SAFE_INTEGER)).not.toThrow();
    expect(calendarReplyObservation(validReply, req, reqSha, Number.MAX_SAFE_INTEGER)).toBeUndefined();

    let getterCalls = 0;
    const getterBusySlot: Record<string, unknown> = { end: req.coverage.start + 120_000 };
    Object.defineProperty(getterBusySlot, "start", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return req.coverage.start + 60_000;
      },
    });
    const replyWithNestedGetter = makeReplyPayload(req, reqSha, {
      observation: {
        ...(validReply.observation as Record<string, unknown>),
        busy: [getterBusySlot],
      },
    });
    expect(calendarReplyObservation(replyWithNestedGetter, req, reqSha, NOW_MS)).toBeUndefined();
    expect(getterCalls).toBe(0);

    const extraPropBusy = [{ start: req.coverage.start + 60_000, end: req.coverage.start + 120_000 }];
    (extraPropBusy as unknown as Record<string, unknown>).smuggled = true;
    const replyWithExtraBusyProp = makeReplyPayload(req, reqSha, {
      observation: {
        ...(validReply.observation as Record<string, unknown>),
        busy: extraPropBusy,
      },
    });
    expect(calendarReplyObservation(replyWithExtraBusyProp, req, reqSha, NOW_MS)).toBeUndefined();

    const revokedReply = Proxy.revocable(validReply, {});
    revokedReply.revoke();
    expect(() => calendarReplyObservation(revokedReply.proxy, req, reqSha, NOW_MS)).not.toThrow();
    expect(calendarReplyObservation(revokedReply.proxy, req, reqSha, NOW_MS)).toBeUndefined();
  });

  test("calendarOwnerProof validates owner plain-record shape, 64-hex requestSha256, and Date epoch bounds without leaking extra fields or throwing on revoked proxies, and returns frozen proofs", () => {
    const owner: CalendarSchedulingOwner = {
      app: "friends",
      personId: "11111111-1111-4111-8111-111111111111",
      memberId: "friends_22222222-2222-4222-8222-222222222222",
    };
    const sha = "b".repeat(64);
    const proof = calendarOwnerProof(owner, sha, NOW_MS);
    expect(proof).toEqual({
      ...owner,
      purpose: calendarSchedulingPurpose,
      requestSha256: sha,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + calendarAuthorityLifetimeMs,
    });
    expect(Object.isFrozen(proof)).toBe(true);

    const ownerWithLeakedPii = {
      ...owner,
      e164: "+12125550181",
      connectionId: "33333333-3333-4333-8333-333333333333",
    } as unknown as CalendarSchedulingOwner;
    expect(calendarOwnerProof(ownerWithLeakedPii, sha, NOW_MS)).toBeUndefined();

    let getterCalls = 0;
    const getterOwner = { app: "friends", memberId: owner.memberId } as unknown as CalendarSchedulingOwner;
    Object.defineProperty(getterOwner, "personId", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return owner.personId;
      },
    });
    expect(calendarOwnerProof(getterOwner, sha, NOW_MS)).toBeUndefined();
    expect(getterCalls).toBe(0);

    const revokedOwner = Proxy.revocable(owner as unknown as Record<string, unknown>, {});
    revokedOwner.revoke();
    expect(() =>
      calendarOwnerProof(revokedOwner.proxy as unknown as CalendarSchedulingOwner, sha, NOW_MS),
    ).not.toThrow();
    expect(
      calendarOwnerProof(revokedOwner.proxy as unknown as CalendarSchedulingOwner, sha, NOW_MS),
    ).toBeUndefined();
    expect(() => calendarOwnerProof(null as unknown as CalendarSchedulingOwner, sha, NOW_MS)).not.toThrow();
    expect(calendarOwnerProof(null as unknown as CalendarSchedulingOwner, sha, NOW_MS)).toBeUndefined();

    expect(calendarOwnerProof(owner, "", NOW_MS)).toBeUndefined();
    expect(calendarOwnerProof(owner, "not-a-sha256", NOW_MS)).toBeUndefined();
    expect(calendarOwnerProof(owner, sha, -1)).toBeUndefined();
    expect(calendarOwnerProof(owner, sha, Number.NaN)).toBeUndefined();
    expect(calendarOwnerProof(owner, sha, MAX_EPOCH_MS - 1_000)).toBeUndefined();
  });

  test("calendarSchedulingBridgeFromEnv and load enforce UTF-8 32-byte secrets, exact Cloud origin, plain owner validation, 12-digit svc unix-second clock bounds, and cumulative monotonic clock progression", async () => {
    expect(() =>
      calendarSchedulingBridgeFromEnv(
        {
          NETWORK_CALENDAR_FREE_BUSY_SECRET: UTF8_30B_SECRET,
          NETWORK_CLOUD_DELIVERY_ORIGIN: "https://calendar.invalid",
          SERVICE_TURN_SECRET: TURN_SECRET,
        },
        () => NOW_MS,
      ),
    ).toThrow();

    for (const badOrigin of [
      "not-a-valid-url",
      "https://calendar.invalid/?",
      "https://calendar.invalid/#",
      "https://calendar.invalid/path",
    ]) {
      expect(() =>
        calendarSchedulingBridgeFromEnv(
          {
            NETWORK_CALENDAR_FREE_BUSY_SECRET: UTF8_32B_SECRET,
            NETWORK_CLOUD_DELIVERY_ORIGIN: badOrigin,
            SERVICE_TURN_SECRET: TURN_SECRET,
          },
          () => NOW_MS,
        ),
      ).toThrow();
    }

    let currentClock = () => NOW_MS;
    let fetchCalls = 0;
    let proofExpiresOffsetMs = 25_000;

    const cloudServer = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        fetchCalls += 1;
        const url = new URL(req.url);
        expect(url.pathname).toBe(calendarPreloadPath);
        const raw = await req.text();
        const verified = await svcVerify(UTF8_32B_SECRET, {
          method: "POST",
          path: calendarPreloadPath,
          headers: req.headers,
          body: raw,
          nowS: Math.floor(NOW_MS / 1000),
        });
        if (!verified.ok) return new Response("unauthorized", { status: 401 });
        const payload = JSON.parse(raw) as CalendarPreloadRequest;
        const connectionId = "99999999-9999-4999-8999-999999999999";
        const replyBody = JSON.stringify({
          app: payload.app,
          personId: payload.personId,
          memberId: payload.memberId,
          purpose: payload.purpose,
          requestSha256: sha256Hex(raw),
          issuedAt: NOW_MS,
          expiresAt: NOW_MS + proofExpiresOffsetMs,
          grant: {
            app: payload.app,
            memberId: payload.memberId,
            purpose: payload.purpose,
            provider: calendarSource,
            connectionId,
            active: true,
            grantedAt: NOW_MS - 60_000,
            expiresAt: NOW_MS + 300_000,
          },
          observation: {
            app: payload.app,
            memberId: payload.memberId,
            purpose: payload.purpose,
            provider: calendarSource,
            connectionId,
            observedAt: NOW_MS,
            coverage: payload.coverage,
            busy: [{ start: payload.coverage.start + 60_000, end: payload.coverage.start + 120_000 }],
          },
        });
        const headers = await svcSign(UTF8_32B_SECRET, {
          method: "POST",
          path: calendarPreloadPath,
          id: `${verified.id}:proof`,
          body: replyBody,
          nowS: Math.floor(NOW_MS / 1000),
        });
        return new Response(replyBody, {
          status: 200,
          headers: { "content-type": "application/json", ...headers },
        });
      },
    });
    onTestFinished(async () => {
      await cloudServer.stop(true);
    });

    const cloudOrigin = new URL(cloudServer.url).origin;
    const bridge = calendarSchedulingBridgeFromEnv(
      {
        PLATFORM_ENV: "dev",
        NETWORK_CALENDAR_FREE_BUSY_SECRET: UTF8_32B_SECRET,
        NETWORK_CLOUD_DELIVERY_ORIGIN: cloudOrigin,
        SERVICE_TURN_SECRET: TURN_SECRET,
      },
      () => currentClock(),
    );
    expect(bridge).toBeDefined();

    const validOwner: CalendarSchedulingOwner = {
      app: "friends",
      personId: "p_cal_utf8",
      memberId: "m_cal_utf8",
    };
    const loaded = await bridge!.load(validOwner);
    expect(loaded).toBeDefined();
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(fetchCalls).toBe(1);

    const beforeOutOfRange = fetchCalls;
    currentClock = () => 1_000_000_000_000_000;
    expect(await bridge!.load(validOwner)).toBeUndefined();
    expect(fetchCalls).toBe(beforeOutOfRange);

    const beforeMalformedOwner = fetchCalls;
    currentClock = () => NOW_MS;
    const revokedOwner = Proxy.revocable(validOwner as unknown as Record<string, unknown>, {});
    revokedOwner.revoke();
    expect(await bridge!.load(revokedOwner.proxy as unknown as CalendarSchedulingOwner)).toBeUndefined();
    expect(
      await bridge!.load({
        ...validOwner,
        e164: "+12125550181",
      } as unknown as CalendarSchedulingOwner),
    ).toBeUndefined();
    expect(fetchCalls).toBe(beforeMalformedOwner);

    proofExpiresOffsetMs = 30_000;
    const regressedTicks = [NOW_MS, NOW_MS + 35_000, NOW_MS + 5_000];
    let idx = 0;
    currentClock = () => regressedTicks[Math.min(idx++, regressedTicks.length - 1)]!;
    expect(await bridge!.load(validOwner)).toBeUndefined();
  });

  test("ownerProof enforces exact calendarOwnerPath, 400 on malformed URLs, bare query or hash delimiters, or invalid UTF-8, 413 on oversized bodies, 12-digit clock bounds, and 403 on revoked-proxy or extra-field resolved owners over HTTP and PostgreSQL", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }

    let currentClock = () => NOW_MS;
    const baseOwner: CalendarSchedulingOwner = {
      app: "friends",
      personId: "11111111-1111-4111-8111-111111111111",
      memberId: "friends_22222222-2222-4222-8222-222222222222",
    };
    let resolverResult: () => unknown = () => baseOwner;

    const bridge = calendarSchedulingBridgeFromEnv(
      {
        PLATFORM_ENV: "dev",
        NETWORK_CALENDAR_FREE_BUSY_SECRET: UTF8_32B_SECRET,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://calendar.invalid",
        SERVICE_TURN_SECRET: TURN_SECRET,
      },
      () => currentClock(),
    )!;

    const malformedReqRes = await bridge.ownerProof(
      { url: "not a valid url", method: "POST" } as unknown as Request,
      async () => baseOwner,
    );
    expect(malformedReqRes.status).toBe(400);

    const revokedReq = Proxy.revocable({ url: `http://localhost${calendarOwnerPath}`, method: "POST" }, {});
    revokedReq.revoke();
    const revokedReqRes = await bridge.ownerProof(
      revokedReq.proxy as unknown as Request,
      async () => baseOwner,
    );
    expect(revokedReqRes.status).toBe(400);

    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        bridge.ownerProof(req, async () => resolverResult() as CalendarSchedulingOwner | undefined),
    });
    onTestFinished(async () => {
      await server.stop(true);
    });

    const validNonce = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
    const validInput = makeOwnerRequest({
      organizationId: "11111111-AAAA-4BBB-8CCC-DDDDDDDDDDDD",
      userId: "22222222-AAAA-4BBB-8CCC-DDDDDDDDDDDD",
      connectionId: "33333333-AAAA-4BBB-8CCC-DDDDDDDDDDDD",
      nonce: validNonce,
    });
    const validBody = JSON.stringify(validInput);
    const validHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: calendarOwnerPath,
      id: `calendar-owner:${validNonce}`,
      body: validBody,
      nowS: Math.floor(NOW_MS / 1000),
    });

    const wrongPathRes = await fetch(new URL("/internal/wrong-calendar-owner", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", ...validHeaders },
      body: validBody,
    });
    expect(wrongPathRes.status).toBe(404);

    for (const badSuffix of ["?foo=1", "?"]) {
      const queryRes = await fetch(new URL(`${calendarOwnerPath}${badSuffix}`, server.url), {
        method: "POST",
        headers: { "content-type": "application/json", ...validHeaders },
        body: validBody,
      });
      expect(queryRes.status).toBe(400);
    }

    const bareHashDirectRes = await bridge.ownerProof(
      new Request(`http://localhost${calendarOwnerPath}#`, {
        method: "POST",
        headers: { "content-type": "application/json", ...validHeaders },
        body: validBody,
      }),
      async () => baseOwner,
    );
    expect(bareHashDirectRes.status).toBe(400);

    const getRes = await fetch(new URL(calendarOwnerPath, server.url), { method: "GET" });
    expect(getRes.status).toBe(405);

    const oversizedRes = await fetch(new URL(calendarOwnerPath, server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(CALENDAR_SCHEDULING_MAX_BODY + 1),
    });
    expect(oversizedRes.status).toBe(413);

    const badUtf8Res = await fetch(new URL(calendarOwnerPath, server.url), {
      method: "POST",
      body: new Uint8Array([0xff, 0xfe]),
    });
    expect(badUtf8Res.status).toBe(400);

    currentClock = () => 1_000_000_000_000_000;
    const outOfRangeClockRes = await fetch(new URL(calendarOwnerPath, server.url), {
      method: "POST",
      headers: { "content-type": "application/json", ...validHeaders },
      body: validBody,
    });
    expect(outOfRangeClockRes.status).toBe(503);
    currentClock = () => NOW_MS;

    for (const badOwnerFactory of [
      () => makeAsyncRevokedProxy({}),
      () => ({ ...baseOwner, e164: "+12125550181" }),
      () =>
        new Proxy(
          {},
          {
            get(_t, prop) {
              return prop === "then" ? undefined : undefined;
            },
            getPrototypeOf() {
              throw new Error("owner_proto_trap");
            },
          },
        ),
    ]) {
      resolverResult = badOwnerFactory;
      const badOwnerRes = await fetch(new URL(calendarOwnerPath, server.url), {
        method: "POST",
        headers: { "content-type": "application/json", ...validHeaders },
        body: validBody,
      });
      expect(badOwnerRes.status).toBe(403);
    }
    resolverResult = () => baseOwner;

    const okRes = await fetch(new URL(calendarOwnerPath, server.url), {
      method: "POST",
      headers: { "content-type": "application/json", ...validHeaders },
      body: validBody,
    });
    expect(okRes.status).toBe(200);

    if (pgAvailable) {
      const url = await migratedDb("calendar_scheduling_hardening");
      const clock = new SimClock(NOW_MS);
      const app = APPS.friends;
      const e164 = "+12125550189";
      const service = new NetworkService({
        url,
        clock,
        photoStorage: null,
        log: () => {},
        notify: false,
        tokens: `safety@friends:${SAFETY_TOKEN}`,
        env: {
          PLATFORM_ENV: "dev",
          SERVICE_TURN_SECRET: TURN_SECRET,
          NETWORK_CALENDAR_FREE_BUSY_SECRET: UTF8_32B_SECRET,
          NETWORK_CLOUD_DELIVERY_ORIGIN: "https://calendar.invalid",
        },
        networks: [{ id: "friends:nyc", matchingEnabled: false }],
        calendarFreeBusyFetch: async () => new Response(null, { status: 403 }),
      });
      try {
        await service.start();
        const joined = await service.accounts.join(
          app,
          { e164, personId: null },
          { firstName: "Ari", age: 30, consent: { sms: true, wording: app.consent.text } },
        );
        if (!joined.ok) throw new Error("Fixture join refused");
        const memberId = joined.membership.memberId;
        for (const check of ["age", "liveness"]) {
          const verified = await service.fetch(
            new Request(`http://localhost/apps/friends/members/${encodeURIComponent(memberId)}/verify`, {
              method: "POST",
              headers: { authorization: `Bearer ${SAFETY_TOKEN}`, "content-type": "application/json" },
              body: JSON.stringify({ check, result: "pass", note: "Adult calendar hardening fixture" }),
            }),
          );
          expect(verified.status).toBe(200);
        }
        const turnInput: TurnRequest = {
          app: app.id,
          from: e164,
          messageId: "cal-hardening-enable",
          text: "CALENDAR",
          channel: "blooio",
          transport: "imessage",
          receivedAt: clock.now(),
          to: null,
        };
        const turnBody = JSON.stringify(turnInput);
        const turnHeaders = await svcSign(TURN_SECRET, {
          method: "POST",
          path: TURN_PATH,
          id: turnInput.messageId,
          body: turnBody,
          nowS: Math.floor(clock.now() / 1000),
        });
        const turnRes = await service.fetch(
          new Request(`http://localhost${TURN_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...turnHeaders },
            body: turnBody,
          }),
        );
        expect(turnRes.status).toBe(200);

        const pgNonce = randomUUID().toUpperCase();
        const pgOwnerBody = JSON.stringify({
          app: app.id,
          e164,
          organizationId: randomUUID().toUpperCase(),
          userId: randomUUID().toUpperCase(),
          connectionId: randomUUID().toUpperCase(),
          purpose: calendarSchedulingPurpose,
          nonce: pgNonce,
        } satisfies CalendarOwnerRequest);
        const pgOwnerHeaders = await svcSign(UTF8_32B_SECRET, {
          method: "POST",
          path: calendarOwnerPath,
          id: `calendar-owner:${pgNonce}`,
          body: pgOwnerBody,
          nowS: Math.floor(clock.now() / 1000),
        });
        const pgProofRes = await service.fetch(
          new Request(`http://localhost${calendarOwnerPath}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...pgOwnerHeaders },
            body: pgOwnerBody,
          }),
        );
        expect(pgProofRes.status).toBe(200);
        const pgProofText = await pgProofRes.text();
        expect(JSON.parse(pgProofText)).toEqual({
          app: app.id,
          personId: joined.membership.personId,
          memberId,
          purpose: calendarSchedulingPurpose,
          requestSha256: sha256Hex(pgOwnerBody),
          issuedAt: clock.now(),
          expiresAt: clock.now() + calendarAuthorityLifetimeMs,
        });
      } finally {
        await service.close();
        await dropDb(url);
      }
    }
  });
});
