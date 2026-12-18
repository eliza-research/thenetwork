import { createHash, randomUUID } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import {
  PROFILE_REVIEW_DISCONNECT_PATH,
  parseProfileReviewDisconnectProof,
  parseProfileReviewDisconnectProofRequest,
  parseProfileReviewDisconnectRequest,
  type ProfileReviewDisconnectProof,
  type ProfileReviewDisconnectRequest,
} from "../../core/src/svc/profile-review-disconnect.ts";
import {
  PROFILE_REVIEW_WITHDRAWAL_PATH,
  parseProfileReviewWithdrawalProof,
  parseProfileReviewWithdrawalProofRequest,
  parseProfileReviewWithdrawalRequest,
  type ProfileReviewWithdrawalProof,
  type ProfileReviewWithdrawalRequest,
} from "../../core/src/svc/profile-review-withdrawal.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import {
  profileSuggestionDisconnectEndpoint,
  type ConnectionCleanupCounts,
} from "../service/profile-suggestion-disconnect-endpoint.ts";
import { profileSuggestionWithdrawalEndpoint } from "../service/profile-suggestion-withdrawal-endpoint.ts";
import {
  ProfileSuggestions,
  type SourceSuggestion,
  type SuggestionOwner,
} from "../service/profile-suggestions.ts";

const NOW_MS = Date.UTC(2026, 11, 13, 10, 15, 0);
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const ASCII_SECRET = "profile-review-cleanup-hardening-secret-0123";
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

function makeDisconnectRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    operation: "disconnect",
    app: "friends",
    personId: "11111111-1111-4111-8111-111111111111",
    memberId: "member-one",
    connectionId: "22222222-2222-4222-8222-222222222222",
    revokedEventId: "revoked:event:1",
    requestNonce: "33333333-3333-4333-8333-333333333333",
    ...overrides,
  };
}

function makeDisconnectProof(
  req: Record<string, unknown>,
  requestSha256: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...req,
    purpose: "network-profile-review-revoked-owner-v1",
    requestSha256,
    userId: "44444444-4444-4444-8444-444444444444",
    organizationId: "55555555-5555-4555-8555-555555555555",
    chatId: "personal:66666666-6666-4666-8666-666666666666",
    connectionState: "revoked",
    revokedAt: NOW_MS - 1_000,
    issuedAt: NOW_MS,
    expiresAt: NOW_MS + 10_000,
    ...overrides,
  };
}

function makeWithdrawalRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 2,
    operation: "withdraw",
    app: "friends",
    personId: "11111111-1111-4111-8111-111111111111",
    memberId: "member-one",
    connectionId: "22222222-2222-4222-8222-222222222222",
    withdrawalId: "77777777-7777-4777-8777-777777777777",
    requestNonce: "88888888-8888-4888-8888-888888888888",
    ...overrides,
  };
}

function makeWithdrawalProof(
  req: Record<string, unknown>,
  requestSha256: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...req,
    purpose: "network-profile-review-withdrawal-v2",
    requestSha256,
    userId: "44444444-4444-4444-8444-444444444444",
    organizationId: "55555555-5555-4555-8555-555555555555",
    chatId: "personal:66666666-6666-4666-8666-666666666666",
    cutoffAt: NOW_MS - 1_000,
    issuedAt: NOW_MS,
    expiresAt: NOW_MS + 10_000,
    channel: "blooio",
    messageId: "withdrawal-msg-1",
    commandSha256: sha256Hex("Stop using Gmail to learn about me"),
    ...overrides,
  };
}

describe("spec/profileSuggestionSource.md & spec/models/profile_learning.md — profile review disconnect & withdrawal hardening", () => {
  test("disconnect parsers reject non-string operation or app coercion, validate proof request inputs, guard non-string digests, and enforce valid epoch bounds", () => {
    const validReq = parseProfileReviewDisconnectRequest(makeDisconnectRequest());
    expect(validReq).toBeDefined();
    const reqSha = "a".repeat(64);
    expect(
      parseProfileReviewDisconnectProofRequest({ request: makeDisconnectRequest(), requestSha256: reqSha }),
    ).toBeDefined();
    expect(
      parseProfileReviewDisconnectProof(makeDisconnectProof(validReq as unknown as Record<string, unknown>, reqSha), validReq!, reqSha, NOW_MS),
    ).toBeDefined();

    for (const invalidReq of [
      makeDisconnectRequest({ operation: ["disconnect"] }),
      makeDisconnectRequest({ app: ["friends"] }),
      makeDisconnectRequest({
        operation: {
          toString() {
            return "disconnect";
          },
        },
      }),
      makeDisconnectRequest({
        app: {
          [Symbol.toPrimitive]() {
            throw new Error("app_coercion_trap");
          },
        },
      }),
    ]) {
      expect(() => parseProfileReviewDisconnectRequest(invalidReq)).not.toThrow();
      expect(parseProfileReviewDisconnectRequest(invalidReq)).toBeUndefined();
      expect(
        parseProfileReviewDisconnectProofRequest({ request: invalidReq, requestSha256: reqSha }),
      ).toBeUndefined();
    }

    const baseProof = makeDisconnectProof(validReq as unknown as Record<string, unknown>, reqSha);
    expect(() =>
      parseProfileReviewDisconnectProof(
        baseProof,
        null as unknown as ProfileReviewDisconnectRequest,
        reqSha,
        NOW_MS,
      ),
    ).not.toThrow();
    expect(
      parseProfileReviewDisconnectProof(
        baseProof,
        null as unknown as ProfileReviewDisconnectRequest,
        reqSha,
        NOW_MS,
      ),
    ).toBeUndefined();

    const forgedReq = {
      ...validReq!,
      version: 99,
      operation: "pwn",
      app: "evil",
      personId: "not-a-uuid",
    } as unknown as ProfileReviewDisconnectRequest;
    const forgedProof = makeDisconnectProof(forgedReq as unknown as Record<string, unknown>, reqSha);
    expect(parseProfileReviewDisconnectProof(forgedProof, forgedReq, reqSha, NOW_MS)).toBeUndefined();

    const throwingSha = {
      toString() {
        throw new Error("sha_to_string_trap");
      },
    };
    expect(() =>
      parseProfileReviewDisconnectProof(baseProof, validReq!, throwingSha as unknown as string, NOW_MS),
    ).not.toThrow();
    expect(
      parseProfileReviewDisconnectProof(baseProof, validReq!, throwingSha as unknown as string, NOW_MS),
    ).toBeUndefined();

    const outOfDateRangeNow = MAX_EPOCH_MS + 10_000;
    const outOfDateRangeProof = makeDisconnectProof(
      validReq as unknown as Record<string, unknown>,
      reqSha,
      {
        revokedAt: MAX_EPOCH_MS + 5_000,
        issuedAt: outOfDateRangeNow,
        expiresAt: outOfDateRangeNow + 10_000,
      },
    );
    expect(
      parseProfileReviewDisconnectProof(outOfDateRangeProof, validReq!, reqSha, outOfDateRangeNow),
    ).toBeUndefined();
  });

  test("withdrawal parsers reject non-string operation, app, or proof channel coercion and enforce valid request and epoch bounds", () => {
    const validReq = parseProfileReviewWithdrawalRequest(makeWithdrawalRequest());
    expect(validReq).toBeDefined();
    const reqSha = "b".repeat(64);
    expect(
      parseProfileReviewWithdrawalProofRequest({ request: makeWithdrawalRequest(), requestSha256: reqSha }),
    ).toBeDefined();
    const baseProof = makeWithdrawalProof(validReq as unknown as Record<string, unknown>, reqSha);
    expect(parseProfileReviewWithdrawalProof(baseProof, validReq!, reqSha, NOW_MS)).toBeDefined();

    for (const invalidReq of [
      makeWithdrawalRequest({ operation: ["withdraw"] }),
      makeWithdrawalRequest({ app: ["friends"] }),
      makeWithdrawalRequest({
        operation: {
          toString() {
            return "withdraw";
          },
        },
      }),
      makeWithdrawalRequest({
        app: {
          [Symbol.toPrimitive]() {
            throw new Error("withdrawal_app_trap");
          },
        },
      }),
    ]) {
      expect(() => parseProfileReviewWithdrawalRequest(invalidReq)).not.toThrow();
      expect(parseProfileReviewWithdrawalRequest(invalidReq)).toBeUndefined();
      expect(
        parseProfileReviewWithdrawalProofRequest({ request: invalidReq, requestSha256: reqSha }),
      ).toBeUndefined();
    }

    for (const badChannel of [
      ["blooio"],
      ["twilio"],
      {
        toString() {
          return "blooio";
        },
      },
      {
        [Symbol.toPrimitive]() {
          throw new Error("channel_trap");
        },
      },
    ]) {
      const candidate = { ...baseProof, channel: badChannel };
      expect(() => parseProfileReviewWithdrawalProof(candidate, validReq!, reqSha, NOW_MS)).not.toThrow();
      expect(parseProfileReviewWithdrawalProof(candidate, validReq!, reqSha, NOW_MS)).toBeUndefined();
    }

    expect(() =>
      parseProfileReviewWithdrawalProof(
        baseProof,
        null as unknown as ProfileReviewWithdrawalRequest,
        reqSha,
        NOW_MS,
      ),
    ).not.toThrow();
    expect(
      parseProfileReviewWithdrawalProof(
        baseProof,
        null as unknown as ProfileReviewWithdrawalRequest,
        reqSha,
        NOW_MS,
      ),
    ).toBeUndefined();

    const outOfDateRangeNow = MAX_EPOCH_MS + 10_000;
    const outOfDateRangeProof = makeWithdrawalProof(
      validReq as unknown as Record<string, unknown>,
      reqSha,
      {
        cutoffAt: MAX_EPOCH_MS + 5_000,
        issuedAt: outOfDateRangeNow,
        expiresAt: outOfDateRangeNow + 10_000,
      },
    );
    expect(
      parseProfileReviewWithdrawalProof(outOfDateRangeProof, validReq!, reqSha, outOfDateRangeNow),
    ).toBeUndefined();
  });

  test("disconnect and withdrawal parsers reject non-plain prototypes, symbol keys, and getter or empty-accessor descriptors without invoking getters while returning deep-frozen clones", () => {
    const reqSha = "c".repeat(64);
    const rawDiscReq = makeDisconnectRequest();
    const parsedDiscReq = parseProfileReviewDisconnectRequest(rawDiscReq);
    expect(parsedDiscReq).toBeDefined();
    expect(parsedDiscReq).not.toBe(rawDiscReq);
    expect(Object.isFrozen(parsedDiscReq)).toBe(true);

    const rawDiscWrapper = { request: makeDisconnectRequest(), requestSha256: reqSha };
    const parsedDiscWrapper = parseProfileReviewDisconnectProofRequest(rawDiscWrapper);
    expect(parsedDiscWrapper).toBeDefined();
    expect(parsedDiscWrapper).not.toBe(rawDiscWrapper);
    expect(Object.isFrozen(parsedDiscWrapper)).toBe(true);
    expect(Object.isFrozen(parsedDiscWrapper!.request)).toBe(true);
    rawDiscWrapper.request.operation = "delete";
    expect(parsedDiscWrapper!.request.operation).toBe("disconnect");

    const rawDiscProof = makeDisconnectProof(parsedDiscReq as unknown as Record<string, unknown>, reqSha);
    const parsedDiscProof = parseProfileReviewDisconnectProof(rawDiscProof, parsedDiscReq!, reqSha, NOW_MS);
    expect(parsedDiscProof).toBeDefined();
    expect(parsedDiscProof).not.toBe(rawDiscProof);
    expect(Object.isFrozen(parsedDiscProof)).toBe(true);

    const rawWithReq = makeWithdrawalRequest();
    const parsedWithReq = parseProfileReviewWithdrawalRequest(rawWithReq);
    expect(parsedWithReq).toBeDefined();
    expect(parsedWithReq).not.toBe(rawWithReq);
    expect(Object.isFrozen(parsedWithReq)).toBe(true);

    const rawWithWrapper = { request: makeWithdrawalRequest(), requestSha256: reqSha };
    const parsedWithWrapper = parseProfileReviewWithdrawalProofRequest(rawWithWrapper);
    expect(parsedWithWrapper).toBeDefined();
    expect(parsedWithWrapper).not.toBe(rawWithWrapper);
    expect(Object.isFrozen(parsedWithWrapper)).toBe(true);
    expect(Object.isFrozen(parsedWithWrapper!.request)).toBe(true);
    rawWithWrapper.request.operation = "delete";
    expect(parsedWithWrapper!.request.operation).toBe("withdraw");

    const rawWithProof = makeWithdrawalProof(parsedWithReq as unknown as Record<string, unknown>, reqSha);
    const parsedWithProof = parseProfileReviewWithdrawalProof(rawWithProof, parsedWithReq!, reqSha, NOW_MS);
    expect(parsedWithProof).toBeDefined();
    expect(parsedWithProof).not.toBe(rawWithProof);
    expect(Object.isFrozen(parsedWithProof)).toBe(true);

    expect(
      parseProfileReviewDisconnectRequest(Object.assign(Object.create({ extra: 1 }), makeDisconnectRequest())),
    ).toBeUndefined();
    expect(
      parseProfileReviewWithdrawalRequest(Object.assign(Object.create({ extra: 1 }), makeWithdrawalRequest())),
    ).toBeUndefined();

    const discWithSymbol = makeDisconnectRequest();
    (discWithSymbol as Record<symbol, unknown>)[Symbol("tag")] = 1;
    expect(parseProfileReviewDisconnectRequest(discWithSymbol)).toBeUndefined();

    const withWithSymbol = makeWithdrawalRequest();
    (withWithSymbol as Record<symbol, unknown>)[Symbol("tag")] = 1;
    expect(parseProfileReviewWithdrawalRequest(withWithSymbol)).toBeUndefined();

    let getterCalls = 0;
    const getterDisc = makeDisconnectRequest();
    Object.defineProperty(getterDisc, "operation", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "disconnect";
      },
    });
    expect(parseProfileReviewDisconnectRequest(getterDisc)).toBeUndefined();
    expect(getterCalls).toBe(0);

    const getterWithProof = makeWithdrawalProof(parsedWithReq as unknown as Record<string, unknown>, reqSha);
    Object.defineProperty(getterWithProof, "channel", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "blooio";
      },
    });
    expect(parseProfileReviewWithdrawalProof(getterWithProof, parsedWithReq!, reqSha, NOW_MS)).toBeUndefined();
    expect(getterCalls).toBe(0);

    const emptyAccessorDisc = makeDisconnectRequest();
    Object.defineProperty(emptyAccessorDisc, "operation", {
      enumerable: true,
      get: undefined,
      set: undefined,
    });
    expect(parseProfileReviewDisconnectRequest(emptyAccessorDisc)).toBeUndefined();

    const emptyAccessorWith = makeWithdrawalRequest();
    Object.defineProperty(emptyAccessorWith, "operation", {
      enumerable: true,
      get: undefined,
      set: undefined,
    });
    expect(parseProfileReviewWithdrawalRequest(emptyAccessorWith)).toBeUndefined();

    const revokedDiscReq = Proxy.revocable(makeDisconnectRequest(), {});
    revokedDiscReq.revoke();
    const revokedDiscProof = Proxy.revocable(rawDiscProof, {});
    revokedDiscProof.revoke();
    const revokedWithReq = Proxy.revocable(makeWithdrawalRequest(), {});
    revokedWithReq.revoke();
    const revokedWithProof = Proxy.revocable(rawWithProof, {});
    revokedWithProof.revoke();

    expect(() => parseProfileReviewDisconnectRequest(revokedDiscReq.proxy)).not.toThrow();
    expect(parseProfileReviewDisconnectRequest(revokedDiscReq.proxy)).toBeUndefined();
    expect(() => parseProfileReviewDisconnectProofRequest(revokedDiscReq.proxy)).not.toThrow();
    expect(parseProfileReviewDisconnectProofRequest(revokedDiscReq.proxy)).toBeUndefined();
    expect(() =>
      parseProfileReviewDisconnectProofRequest({ request: revokedDiscReq.proxy, requestSha256: reqSha }),
    ).not.toThrow();
    expect(
      parseProfileReviewDisconnectProofRequest({ request: revokedDiscReq.proxy, requestSha256: reqSha }),
    ).toBeUndefined();
    expect(() =>
      parseProfileReviewDisconnectProof(revokedDiscProof.proxy, parsedDiscReq!, reqSha, NOW_MS),
    ).not.toThrow();
    expect(
      parseProfileReviewDisconnectProof(revokedDiscProof.proxy, parsedDiscReq!, reqSha, NOW_MS),
    ).toBeUndefined();
    expect(() =>
      parseProfileReviewDisconnectProof(
        rawDiscProof,
        revokedDiscReq.proxy as unknown as ProfileReviewDisconnectRequest,
        reqSha,
        NOW_MS,
      ),
    ).not.toThrow();
    expect(
      parseProfileReviewDisconnectProof(
        rawDiscProof,
        revokedDiscReq.proxy as unknown as ProfileReviewDisconnectRequest,
        reqSha,
        NOW_MS,
      ),
    ).toBeUndefined();

    expect(() => parseProfileReviewWithdrawalRequest(revokedWithReq.proxy)).not.toThrow();
    expect(parseProfileReviewWithdrawalRequest(revokedWithReq.proxy)).toBeUndefined();
    expect(() => parseProfileReviewWithdrawalProofRequest(revokedWithReq.proxy)).not.toThrow();
    expect(parseProfileReviewWithdrawalProofRequest(revokedWithReq.proxy)).toBeUndefined();
    expect(() =>
      parseProfileReviewWithdrawalProofRequest({ request: revokedWithReq.proxy, requestSha256: reqSha }),
    ).not.toThrow();
    expect(
      parseProfileReviewWithdrawalProofRequest({ request: revokedWithReq.proxy, requestSha256: reqSha }),
    ).toBeUndefined();
    expect(() =>
      parseProfileReviewWithdrawalProof(revokedWithProof.proxy, parsedWithReq!, reqSha, NOW_MS),
    ).not.toThrow();
    expect(
      parseProfileReviewWithdrawalProof(revokedWithProof.proxy, parsedWithReq!, reqSha, NOW_MS),
    ).toBeUndefined();
    expect(() =>
      parseProfileReviewWithdrawalProof(
        rawWithProof,
        revokedWithReq.proxy as unknown as ProfileReviewWithdrawalRequest,
        reqSha,
        NOW_MS,
      ),
    ).not.toThrow();
    expect(
      parseProfileReviewWithdrawalProof(
        rawWithProof,
        revokedWithReq.proxy as unknown as ProfileReviewWithdrawalRequest,
        reqSha,
        NOW_MS,
      ),
    ).toBeUndefined();

    for (const trapProxy of [
      new Proxy(makeDisconnectRequest(), {
        getPrototypeOf() {
          throw new Error("proto_trap");
        },
      }),
      new Proxy(makeDisconnectRequest(), {
        ownKeys() {
          throw new Error("own_keys_trap");
        },
      }),
      new Proxy(makeDisconnectRequest(), {
        getOwnPropertyDescriptor() {
          throw new Error("descriptor_trap");
        },
      }),
    ]) {
      expect(() => parseProfileReviewDisconnectRequest(trapProxy)).not.toThrow();
      expect(parseProfileReviewDisconnectRequest(trapProxy)).toBeUndefined();
    }
  });

  test("profileSuggestionDisconnectEndpoint enforces UTF-8 secret byte length, 400 malformed inputs, out-of-range and cumulative monotonic clock bounds, and single-snapshot counts over SQL and HTTP", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }

    const owner: SuggestionOwner = {
      personId: randomUUID(),
      app: "friends",
      userId: randomUUID(),
      organizationId: randomUUID(),
      chatId: `personal:${randomUUID()}`,
    };
    const connectionId = randomUUID();
    let activeSecret = UTF8_32B_SECRET;
    let currentClock = () => NOW_MS;
    let overrideCounts: ConnectionCleanupCounts | null = null;
    let appliedCount = 0;
    let pgSql: SQL | undefined;

    let applyRevoked: (
      who: SuggestionOwner,
      request: ProfileReviewDisconnectRequest,
      proof: ProfileReviewDisconnectProof,
      fence: () => boolean,
    ) => Promise<ConnectionCleanupCounts | null>;

    if (pgAvailable) {
      const url = await migratedDb("profile_disconnect_hardening");
      pgSql = new SQL(url);
      onTestFinished(async () => {
        await pgSql!.close();
        await dropDb(url);
      });
      await pgSql`insert into platform.people(id,lowest_age,phone_hash) values(${owner.personId},30,'disc-hardening-phone')`;
      await pgSql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile)
        values(${owner.personId},'friends','member-one','active','Alex','{}')`;
      await pgSql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status)
        values('member-one','friends',${owner.personId},'Alex',30,'nyc','active')`;

      const seeder = new ProfileSuggestions(pgSql, async () => ({ issuedAt: NOW_MS - 2_000 }));
      const suggestion: SourceSuggestion = {
        connectionId,
        source: "gmail",
        observedAt: NOW_MS - 3_000,
        kind: "interest",
        value: "I enjoy trail running",
        tags: ["running"],
        confidence: 0.85,
        scope: "agent_private",
      };
      const seeded = await seeder.propose(
        owner,
        {
          windowStart: NOW_MS - 10_000,
          windowEnd: NOW_MS - 1_000,
          timezone: "UTC",
          expiresAt: NOW_MS + 60_000,
          retainOnDisconnect: false,
          allowedKinds: ["interest"],
          suggestions: [suggestion],
        },
        NOW_MS - 2_000,
      );
      expect(seeded).not.toBeNull();

      applyRevoked = async (who, request, proof, fence) => {
        if (overrideCounts) return overrideCounts;
        const store = new ProfileSuggestions(
          pgSql!,
          async () => false,
          async () => fence(),
          { now: () => currentClock(), valid: fence },
        );
        const out = await store.applyRevokedConnection(who, request, proof, fence);
        if (out) appliedCount += 1;
        return out;
      };
    } else {
      applyRevoked = async (_who, _request, _proof, fence) => {
        if (!fence()) return null;
        if (overrideCounts) return overrideCounts;
        appliedCount += 1;
        return { pending: 0, retainedAccepted: 0, linkedFacts: 0 };
      };
    }

    let proofBuilder = (request: ProfileReviewDisconnectRequest, hash: string): unknown => ({
      ...request,
      purpose: "network-profile-review-revoked-owner-v1",
      requestSha256: hash,
      userId: owner.userId,
      organizationId: owner.organizationId,
      chatId: owner.chatId,
      connectionState: "revoked",
      revokedAt: NOW_MS - 1_000,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 10_000,
    });

    const makeDeps = () => ({
      secret: activeSecret,
      now: () => currentClock(),
      valid: () => true,
      resolveRevokedOwner: async (request: ProfileReviewDisconnectRequest, hash: string) =>
        proofBuilder(request, hash),
      applyRevokedConnection: applyRevoked,
    });

    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => profileSuggestionDisconnectEndpoint(req, makeDeps()),
    });
    onTestFinished(async () => {
      await server.stop(true);
    });

    const postRaw = async (rawBody: string | Uint8Array<ArrayBuffer>, id: string, signAtMs = NOW_MS) => {
      const bodyStr = typeof rawBody === "string" ? rawBody : "";
      const headers =
        typeof rawBody === "string"
          ? await svcSign(activeSecret, {
              method: "POST",
              path: PROFILE_REVIEW_DISCONNECT_PATH,
              id,
              body: bodyStr,
              nowS: Math.floor(signAtMs / 1000),
            })
          : {};
      return fetch(new URL(PROFILE_REVIEW_DISCONNECT_PATH, server.url), {
        method: "POST",
        headers,
        body: rawBody,
      });
    };

    const validNonce = randomUUID();
    const validPayload = {
      version: 1 as const,
      operation: "disconnect" as const,
      app: owner.app,
      personId: owner.personId,
      memberId: "member-one",
      connectionId,
      revokedEventId: "revoked:utf8",
      requestNonce: validNonce,
    };
    const utf8OkRes = await postRaw(
      JSON.stringify(validPayload),
      `connection-cleanup:${validNonce}`,
    );
    expect(utf8OkRes.status).toBe(200);
    expect(await utf8OkRes.json()).toEqual({
      kind: "connection_cleanup",
      operation: "disconnect",
      counts: { pending: 0, retainedAccepted: 0, linkedFacts: 0 },
    });

    activeSecret = UTF8_30B_SECRET;
    const shortUtf8Res = await fetch(new URL(PROFILE_REVIEW_DISCONNECT_PATH, server.url), {
      method: "POST",
      body: "{}",
    });
    expect(shortUtf8Res.status).toBe(503);

    activeSecret = ASCII_SECRET;
    const badUtf8Res = await postRaw(new Uint8Array([0xff, 0xfe]), "connection-cleanup:bad-utf8");
    expect(badUtf8Res.status).toBe(400);

    const badJsonRes = await postRaw("{malformed", `connection-cleanup:${randomUUID()}`);
    expect(badJsonRes.status).toBe(400);

    const coercedNonce = randomUUID();
    const coercedRes = await postRaw(
      JSON.stringify({ ...validPayload, operation: ["disconnect"], requestNonce: coercedNonce }),
      `connection-cleanup:${coercedNonce}`,
    );
    expect(coercedRes.status).toBe(400);

    for (const badClock of [-1_000, -1, 1_000_000_000_000_000]) {
      currentClock = () => badClock;
      const nonce = randomUUID();
      const clockRes = await postRaw(
        JSON.stringify({ ...validPayload, requestNonce: nonce }),
        `connection-cleanup:${nonce}`,
        NOW_MS,
      );
      expect(clockRes.status).toBe(503);
    }

    const beforeApplied = appliedCount;
    const regressedTicks = [
      NOW_MS,
      NOW_MS + 100,
      NOW_MS + 15_000,
      NOW_MS + 2_000,
      NOW_MS + 2_000,
      NOW_MS + 2_000,
      NOW_MS + 2_000,
    ];
    let tickIdx = 0;
    currentClock = () => regressedTicks[Math.min(tickIdx++, regressedTicks.length - 1)]!;
    const regressedNonce = randomUUID();
    const regressedRes = await postRaw(
      JSON.stringify({ ...validPayload, requestNonce: regressedNonce }),
      `connection-cleanup:${regressedNonce}`,
      NOW_MS,
    );
    expect(regressedRes.status).toBe(403);
    expect(appliedCount).toBe(beforeApplied);
    if (pgSql) {
      expect(
        await pgSql`select request_nonce from platform.profile_suggestion_connection_receipts where request_nonce=${regressedNonce}`,
      ).toHaveLength(0);
    }

    currentClock = () => NOW_MS;
    let pendingReads = 0;
    const getterCounts = {
      retainedAccepted: 0,
      linkedFacts: 0,
    } as ConnectionCleanupCounts;
    Object.defineProperty(getterCounts, "pending", {
      enumerable: true,
      get() {
        pendingReads += 1;
        return pendingReads === 1 ? 0 : -99;
      },
    });
    overrideCounts = getterCounts;
    const getterCountsNonce = randomUUID();
    const getterCountsRes = await postRaw(
      JSON.stringify({ ...validPayload, requestNonce: getterCountsNonce }),
      `connection-cleanup:${getterCountsNonce}`,
      NOW_MS,
    );
    expect(getterCountsRes.status).toBe(503);
    expect(pendingReads).toBe(0);
    overrideCounts = null;

    const defaultProofBuilder = proofBuilder;
    for (const badResolvedProof of [
      () => makeAsyncRevokedProxy({}),
      () =>
        new Proxy(
          {},
          {
            get(_t, prop) {
              return prop === "then" ? undefined : undefined;
            },
            getPrototypeOf() {
              throw new Error("proof_proto_trap");
            },
          },
        ),
    ]) {
      proofBuilder = badResolvedProof;
      const revokedProofNonce = randomUUID();
      const revokedProofRes = await postRaw(
        JSON.stringify({ ...validPayload, requestNonce: revokedProofNonce }),
        `connection-cleanup:${revokedProofNonce}`,
        NOW_MS,
      );
      expect(revokedProofRes.status).toBe(403);
      expect(await revokedProofRes.json()).toEqual({ error: "cleanup_denied" });
    }
    proofBuilder = defaultProofBuilder;

    overrideCounts = makeAsyncRevokedProxy({ pending: 0, retainedAccepted: 0, linkedFacts: 0 });
    const revokedCountsNonce = randomUUID();
    const revokedCountsRes = await postRaw(
      JSON.stringify({ ...validPayload, requestNonce: revokedCountsNonce }),
      `connection-cleanup:${revokedCountsNonce}`,
      NOW_MS,
    );
    expect(revokedCountsRes.status).toBe(503);
    overrideCounts = null;

    const badUrlRes = await profileSuggestionDisconnectEndpoint(
      { url: "not a valid url", method: "POST" } as unknown as Request,
      makeDeps(),
    );
    expect(badUrlRes.status).toBe(400);
  });

  test("profileSuggestionWithdrawalEndpoint denies non-string proof channel coercion before SQL mutation and enforces UTF-8 secrets, 400 malformed inputs, monotonic clocks, and plain counts", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }

    const owner: SuggestionOwner = {
      personId: randomUUID(),
      app: "friends",
      userId: randomUUID(),
      organizationId: randomUUID(),
      chatId: `personal:${randomUUID()}`,
    };
    const connectionId = randomUUID();
    const messageId = "withdrawal-hardening-msg";
    const commandText = "Stop using Gmail to learn about me";
    const commandSha = sha256Hex(commandText);
    let activeSecret = ASCII_SECRET;
    let currentClock = () => NOW_MS;
    let proofChannel: unknown = "blooio";
    let overrideProof: unknown;
    let overrideCounts: ConnectionCleanupCounts | null = null;
    let appliedCount = 0;
    let pgSql: SQL | undefined;
    let seededBatchId = "";

    let applyWithdrawal: (
      who: SuggestionOwner,
      request: ProfileReviewWithdrawalRequest,
      proof: ProfileReviewWithdrawalProof,
      fence: () => boolean,
    ) => Promise<ConnectionCleanupCounts | null>;

    if (pgAvailable) {
      const url = await migratedDb("profile_withdrawal_hardening");
      pgSql = new SQL(url);
      onTestFinished(async () => {
        await pgSql!.close();
        await dropDb(url);
      });
      await pgSql`insert into platform.people(id,lowest_age,phone_hash) values(${owner.personId},30,'with-hardening-phone')`;
      await pgSql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile)
        values(${owner.personId},'friends','member-one','active','Alex','{}')`;
      await pgSql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status)
        values('member-one','friends',${owner.personId},'Alex',30,'nyc','active')`;
      await pgSql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash)
        values(${`msg:blooio:${messageId}`},${new Date(NOW_MS - 2_000)},${new Date(NOW_MS - 2_000)},'done','with-hardening-phone',
          ${{ outcome: "open", app: owner.app, memberId: "member-one" }}::jsonb,${sha256Hex("inbound-withdrawal")})`;
      await pgSql`insert into network.messages(id,app_id,member_id,direction,body,ts)
        values(${`in:blooio:${messageId}`},'friends','member-one','inbound',${commandText},${new Date(NOW_MS - 2_000)})`;

      const seeder = new ProfileSuggestions(pgSql, async () => ({ issuedAt: NOW_MS - 2_000 }));
      const seeded = await seeder.propose(
        owner,
        {
          windowStart: NOW_MS - 10_000,
          windowEnd: NOW_MS - 1_000,
          timezone: "UTC",
          expiresAt: NOW_MS + 60_000,
          retainOnDisconnect: false,
          allowedKinds: ["interest"],
          suggestions: [
            {
              connectionId,
              source: "gmail",
              observedAt: NOW_MS - 3_000,
              kind: "interest",
              value: "I enjoy bouldering",
              tags: ["bouldering"],
              confidence: 0.9,
              scope: "agent_private",
            },
          ],
        },
        NOW_MS - 2_000,
      );
      expect(seeded).not.toBeNull();
      seededBatchId = seeded!.id;

      applyWithdrawal = async (who, request, proof, fence) => {
        if (overrideCounts) return overrideCounts;
        const store = new ProfileSuggestions(
          pgSql!,
          async () => false,
          async () => fence(),
          { now: () => currentClock(), valid: fence },
        );
        const out = await store.applyOwnerWithdrawal(who, request, proof, fence);
        if (out) appliedCount += 1;
        return out;
      };
    } else {
      applyWithdrawal = async (_who, _request, _proof, fence) => {
        if (!fence()) return null;
        if (overrideCounts) return overrideCounts;
        appliedCount += 1;
        return { pending: 0, retainedAccepted: 0, linkedFacts: 0 };
      };
    }

    const makeDeps = () => ({
      secret: activeSecret,
      now: () => currentClock(),
      valid: () => true,
      resolveWithdrawalOwner: async (request: ProfileReviewWithdrawalRequest, hash: string) =>
        overrideProof !== undefined
          ? overrideProof
          : {
              ...request,
              purpose: "network-profile-review-withdrawal-v2",
              requestSha256: hash,
              userId: owner.userId,
              organizationId: owner.organizationId,
              chatId: owner.chatId,
              cutoffAt: NOW_MS - 1_000,
              issuedAt: NOW_MS,
              expiresAt: NOW_MS + 10_000,
              channel: proofChannel,
              messageId,
              commandSha256: commandSha,
            },
      applyOwnerWithdrawal: applyWithdrawal,
    });

    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => profileSuggestionWithdrawalEndpoint(req, makeDeps()),
    });
    onTestFinished(async () => {
      await server.stop(true);
    });

    const postRaw = async (rawBody: string | Uint8Array<ArrayBuffer>, id: string, signAtMs = NOW_MS) => {
      const headers =
        typeof rawBody === "string"
          ? await svcSign(activeSecret, {
              method: "POST",
              path: PROFILE_REVIEW_WITHDRAWAL_PATH,
              id,
              body: rawBody,
              nowS: Math.floor(signAtMs / 1000),
            })
          : {};
      return fetch(new URL(PROFILE_REVIEW_WITHDRAWAL_PATH, server.url), {
        method: "POST",
        headers,
        body: rawBody,
      });
    };

    const makePayload = (nonce = randomUUID(), withdrawalId = randomUUID()) => ({
      version: 2 as const,
      operation: "withdraw" as const,
      app: owner.app,
      personId: owner.personId,
      memberId: "member-one",
      connectionId,
      withdrawalId,
      requestNonce: nonce,
    });

    proofChannel = ["blooio"];
    const coercedProofPayload = makePayload();
    const coercedProofRes = await postRaw(
      JSON.stringify(coercedProofPayload),
      `learning-withdrawal:${coercedProofPayload.requestNonce}`,
    );
    expect(coercedProofRes.status).toBe(403);
    expect(appliedCount).toBe(0);
    if (pgSql) {
      expect(
        (await pgSql`select status from platform.profile_suggestions where batch_id=${seededBatchId}`)[0]!.status,
      ).toBe("proposed");
      expect(
        (await pgSql`select action_receipts from platform.inbound where id=${`msg:blooio:${messageId}`}`)[0]!.action_receipts,
      ).toEqual({});
    }

    proofChannel = "blooio";
    activeSecret = UTF8_32B_SECRET;
    const utf8Payload = makePayload();
    const utf8Res = await postRaw(
      JSON.stringify(utf8Payload),
      `learning-withdrawal:${utf8Payload.requestNonce}`,
    );
    expect(utf8Res.status).toBe(200);
    expect(await utf8Res.json()).toEqual({
      kind: "owner_withdrawal",
      operation: "withdraw",
      counts: { pending: 0, retainedAccepted: 0, linkedFacts: 0 },
    });

    activeSecret = UTF8_30B_SECRET;
    const shortSecretRes = await fetch(new URL(PROFILE_REVIEW_WITHDRAWAL_PATH, server.url), {
      method: "POST",
      body: "{}",
    });
    expect(shortSecretRes.status).toBe(503);

    activeSecret = ASCII_SECRET;
    expect((await postRaw(new Uint8Array([0xc3, 0x28]), "learning-withdrawal:bad-utf8")).status).toBe(400);
    expect((await postRaw("{unclosed", `learning-withdrawal:${randomUUID()}`)).status).toBe(400);

    for (const badClock of [-1_000, -1, 1_000_000_000_000_000]) {
      currentClock = () => badClock;
      const p = makePayload();
      const res = await postRaw(JSON.stringify(p), `learning-withdrawal:${p.requestNonce}`, NOW_MS);
      expect(res.status).toBe(503);
    }

    const beforeRegressed = appliedCount;
    const regressedTicks = [
      NOW_MS,
      NOW_MS + 100,
      NOW_MS + 15_000,
      NOW_MS + 2_000,
      NOW_MS + 2_000,
      NOW_MS + 2_000,
      NOW_MS + 2_000,
    ];
    let tickIdx = 0;
    currentClock = () => regressedTicks[Math.min(tickIdx++, regressedTicks.length - 1)]!;
    const regressedPayload = makePayload();
    const regressedRes = await postRaw(
      JSON.stringify(regressedPayload),
      `learning-withdrawal:${regressedPayload.requestNonce}`,
      NOW_MS,
    );
    expect(regressedRes.status).toBe(403);
    expect(appliedCount).toBe(beforeRegressed);

    currentClock = () => NOW_MS;
    let getterReads = 0;
    const getterCounts = { pending: 0, retainedAccepted: 0 } as ConnectionCleanupCounts;
    Object.defineProperty(getterCounts, "linkedFacts", {
      enumerable: true,
      get() {
        getterReads += 1;
        return 0;
      },
    });
    overrideCounts = getterCounts;
    const getterPayload = makePayload();
    const getterRes = await postRaw(
      JSON.stringify(getterPayload),
      `learning-withdrawal:${getterPayload.requestNonce}`,
      NOW_MS,
    );
    expect(getterRes.status).toBe(503);
    expect(getterReads).toBe(0);
    overrideCounts = null;

    for (const badWithdrawalProof of [
      makeAsyncRevokedProxy({}),
      new Proxy(
        {},
        {
          get(_t, prop) {
            return prop === "then" ? undefined : undefined;
          },
          ownKeys() {
            throw new Error("withdrawal_own_keys_trap");
          },
        },
      ),
    ]) {
      overrideProof = badWithdrawalProof;
      const revokedWithdrawalPayload = makePayload();
      const revokedWithdrawalRes = await postRaw(
        JSON.stringify(revokedWithdrawalPayload),
        `learning-withdrawal:${revokedWithdrawalPayload.requestNonce}`,
        NOW_MS,
      );
      expect(revokedWithdrawalRes.status).toBe(403);
      expect(await revokedWithdrawalRes.json()).toEqual({ error: "cleanup_denied" });
    }
    overrideProof = undefined;

    const badUrlRes = await profileSuggestionWithdrawalEndpoint(
      { url: "://bad-url", method: "POST" } as unknown as Request,
      makeDeps(),
    );
    expect(badUrlRes.status).toBe(400);
  });
});
