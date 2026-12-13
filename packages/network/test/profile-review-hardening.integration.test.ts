import { createHash, randomUUID } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { NetworkRouteAuthorityV1 } from "../../core/src/svc/contract.ts";
import {
  PROFILE_REVIEW_DISCONNECT_PROOF_PATH,
  type ProfileReviewDisconnectRequest,
} from "../../core/src/svc/profile-review-disconnect.ts";
import {
  PROFILE_REVIEW_OWNER_PATH,
  parseProfileReviewOwnerProof,
  parseProfileReviewOwnerRequest,
  type ProfileReviewOwnerRequest,
} from "../../core/src/svc/profile-review-owner.ts";
import {
  PROFILE_REVIEW_SOURCE_PATH,
  parseProfileReviewSourceProof,
  parseProfileReviewSourceRequest,
  type ProfileReviewSourceRequest,
} from "../../core/src/svc/profile-review-source.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { cloudProfileReviewOwner } from "../service/cloud-profile-review-owner.ts";
import { profileReviewFactory } from "../service/profile-review-factory.ts";
import { profileReviewProofTransport } from "../service/profile-review-proof-transport.ts";
import type { SuggestionTurnIdentity } from "../service/profile-suggestion-endpoint.ts";
import { ProfileSuggestions, type SourceSuggestion, type SuggestionOwner } from "../service/profile-suggestions.ts";
import type { NetworkRoutePolicy } from "../service/route-authority.ts";
import { loadSnapshot } from "../service/snapshot.ts";

const NOW_MS = Date.UTC(2026, 11, 13, 8, 30, 0);
const HTTP_SECRET = "profile-review-hardening-fixture-secret-012345";

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

function makeRouteAuthority(): NetworkRouteAuthorityV1 {
  return {
    version: 1,
    routeId: "route-review-hardening",
    generation: "gen-review-1",
    audience: "network-review-staging",
    realmId: "staging",
  };
}

function makeOwnerRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    channel: "blooio",
    messageId: "msg_owner_hardening_1",
    app: "ntwrk",
    memberId: "owned-member",
    batchId: "11111111-1111-4111-8111-111111111111",
    action: "decide",
    commandSha256: "a".repeat(64),
    networkAuthority: makeRouteAuthority(),
    requestNonce: "22222222-2222-4222-8222-222222222222",
    ...overrides,
  };
}

function makeSourceRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    review: makeOwnerRequest(),
    personId: "33333333-3333-4333-8333-333333333333",
    consent: {
      connectionId: "44444444-4444-4444-8444-444444444444",
      source: "gmail",
      windowStart: NOW_MS - 60_000,
      windowEnd: NOW_MS,
      timezone: "America/Los_Angeles",
      allowedKinds: ["interest"],
      retainOnDisconnect: false,
    },
    ...overrides,
  };
}

describe("spec/profileSuggestionSource.md & spec/profileSuggestionReview.md — profile-review proof & owner hardening", () => {
  test("parseProfileReviewOwnerRequest and parseProfileReviewOwnerProof reject non-string coercion, uppercase digests, and invalid request bindings while accepting reordered networkAuthority keys", () => {
    const validReq = parseProfileReviewOwnerRequest(makeOwnerRequest());
    expect(validReq).toBeDefined();

    for (const nonStringCoercion of [
      { channel: ["blooio"] },
      { app: ["ntwrk"] },
      { action: ["decide"] },
      { channel: { toString: () => "blooio" } },
      {
        action: {
          [Symbol.toPrimitive]() {
            throw new Error("coercion_trap");
          },
        },
      },
    ]) {
      expect(() => parseProfileReviewOwnerRequest(makeOwnerRequest(nonStringCoercion))).not.toThrow();
      expect(parseProfileReviewOwnerRequest(makeOwnerRequest(nonStringCoercion))).toBeUndefined();
    }

    expect(parseProfileReviewOwnerRequest(makeOwnerRequest({ commandSha256: "A".repeat(64) }))).toBeUndefined();

    const selectorSha = "b".repeat(64);
    const sortedAuthority = {
      audience: validReq!.networkAuthority.audience,
      generation: validReq!.networkAuthority.generation,
      realmId: validReq!.networkAuthority.realmId,
      routeId: validReq!.networkAuthority.routeId,
      version: 1 as const,
    };
    const proofWithSortedAuthority = {
      ...validReq!,
      networkAuthority: sortedAuthority,
      purpose: "network-profile-review-owner-v1",
      selectorSha256: selectorSha,
      userId: "55555555-5555-4555-8555-555555555555",
      organizationId: "66666666-6666-4666-8666-666666666666",
      chatId: "personal:77777777-7777-4777-8777-777777777777",
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 15_000,
    };

    expect(parseProfileReviewOwnerProof(proofWithSortedAuthority, validReq!, selectorSha, NOW_MS)).toBeDefined();
    expect(parseProfileReviewOwnerProof(proofWithSortedAuthority, validReq!, "B".repeat(64), NOW_MS)).toBeUndefined();
    expect(() =>
      parseProfileReviewOwnerProof(
        proofWithSortedAuthority,
        null as unknown as ProfileReviewOwnerRequest,
        selectorSha,
        NOW_MS,
      ),
    ).not.toThrow();
    expect(
      parseProfileReviewOwnerProof(
        proofWithSortedAuthority,
        null as unknown as ProfileReviewOwnerRequest,
        selectorSha,
        NOW_MS,
      ),
    ).toBeUndefined();
  });

  test("parseProfileReviewOwnerProof and parseProfileReviewSourceProof reject non-UUID personal chatIds, negative timestamps, unvalidated source requests, and pre-guard comparison traps", () => {
    const validOwnerReq = parseProfileReviewOwnerRequest(makeOwnerRequest())!;
    const validSourceReq = parseProfileReviewSourceRequest(makeSourceRequest())!;
    const sha = "c".repeat(64);

    const baseOwnerProof = {
      ...validOwnerReq,
      purpose: "network-profile-review-owner-v1",
      selectorSha256: sha,
      userId: "55555555-5555-4555-8555-555555555555",
      organizationId: "66666666-6666-4666-8666-666666666666",
      chatId: "personal:77777777-7777-4777-8777-777777777777",
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 15_000,
    };
    const baseSourceProof = {
      version: 1,
      purpose: "network-profile-learning-source-v1",
      requestSha256: sha,
      requestNonce: validSourceReq.review.requestNonce,
      userId: "55555555-5555-4555-8555-555555555555",
      organizationId: "66666666-6666-4666-8666-666666666666",
      personId: validSourceReq.personId,
      app: validSourceReq.review.app,
      chatId: "personal:77777777-7777-4777-8777-777777777777",
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 4_000,
      pendingExpiresAt: NOW_MS + 60_000,
    };

    for (const badChatId of [
      "personal:------------------------------------",
      "personal:00000000-0000-0000-0000-000000000000",
      "personal:77777777-7777-9777-8777-777777777777",
    ]) {
      expect(
        parseProfileReviewOwnerProof({ ...baseOwnerProof, chatId: badChatId }, validOwnerReq, sha, NOW_MS),
      ).toBeUndefined();
      expect(
        parseProfileReviewSourceProof({ ...baseSourceProof, chatId: badChatId }, validSourceReq, sha, NOW_MS),
      ).toBeUndefined();
    }

    expect(
      parseProfileReviewOwnerProof(
        { ...baseOwnerProof, issuedAt: -5_000, expiresAt: -1_000 },
        validOwnerReq,
        sha,
        -4_000,
      ),
    ).toBeUndefined();
    expect(
      parseProfileReviewSourceProof(
        { ...baseSourceProof, issuedAt: -5_000, expiresAt: -1_000, pendingExpiresAt: 1_000 },
        validSourceReq,
        sha,
        -4_000,
      ),
    ).toBeUndefined();

    expect(() =>
      parseProfileReviewSourceProof(baseSourceProof, null as unknown as ProfileReviewSourceRequest, sha, NOW_MS),
    ).not.toThrow();
    expect(
      parseProfileReviewSourceProof(baseSourceProof, null as unknown as ProfileReviewSourceRequest, sha, NOW_MS),
    ).toBeUndefined();

    const forgedSourceReq = {
      ...validSourceReq,
      consent: { ...validSourceReq.consent, windowStart: NOW_MS + 10_000, windowEnd: NOW_MS },
    } as ProfileReviewSourceRequest;
    expect(parseProfileReviewSourceProof(baseSourceProof, forgedSourceReq, sha, NOW_MS)).toBeUndefined();

    const throwingExpiresAt = {
      ...baseSourceProof,
      expiresAt: {
        valueOf() {
          throw new Error("expires_at_trap");
        },
      },
    };
    expect(() => parseProfileReviewSourceProof(throwingExpiresAt, validSourceReq, sha, NOW_MS)).not.toThrow();
    expect(parseProfileReviewSourceProof(throwingExpiresAt, validSourceReq, sha, NOW_MS)).toBeUndefined();
  });

  test("profile-review parsers reject non-plain prototypes, symbol keys, and getter TOCTOU while returning deep-frozen clones", () => {
    const rawOwnerReq = makeOwnerRequest();
    const parsedOwnerReq = parseProfileReviewOwnerRequest(rawOwnerReq);
    expect(parsedOwnerReq).toBeDefined();
    expect(parsedOwnerReq).not.toBe(rawOwnerReq);
    expect(Object.isFrozen(parsedOwnerReq)).toBe(true);
    expect(Object.isFrozen(parsedOwnerReq!.networkAuthority)).toBe(true);

    const rawSourceReq = makeSourceRequest();
    const parsedSourceReq = parseProfileReviewSourceRequest(rawSourceReq);
    expect(parsedSourceReq).toBeDefined();
    expect(parsedSourceReq).not.toBe(rawSourceReq);
    expect(Object.isFrozen(parsedSourceReq)).toBe(true);
    expect(Object.isFrozen(parsedSourceReq!.review)).toBe(true);
    expect(Object.isFrozen(parsedSourceReq!.consent)).toBe(true);
    expect(Object.isFrozen(parsedSourceReq!.consent.allowedKinds)).toBe(true);
    (rawSourceReq.consent as { allowedKinds: string[] }).allowedKinds.push("goal");
    expect(parsedSourceReq!.consent.allowedKinds).toEqual(["interest"]);

    const sha = "d".repeat(64);
    const rawOwnerProof = {
      ...parsedOwnerReq!,
      purpose: "network-profile-review-owner-v1",
      selectorSha256: sha,
      userId: "55555555-5555-4555-8555-555555555555",
      organizationId: "66666666-6666-4666-8666-666666666666",
      chatId: "personal:77777777-7777-4777-8777-777777777777",
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 15_000,
    };
    const parsedOwnerProof = parseProfileReviewOwnerProof(rawOwnerProof, parsedOwnerReq!, sha, NOW_MS);
    expect(parsedOwnerProof).toBeDefined();
    expect(parsedOwnerProof).not.toBe(rawOwnerProof);
    expect(Object.isFrozen(parsedOwnerProof)).toBe(true);
    expect(Object.isFrozen(parsedOwnerProof!.networkAuthority)).toBe(true);

    const rawSourceProof = {
      version: 1,
      purpose: "network-profile-learning-source-v1",
      requestSha256: sha,
      requestNonce: parsedSourceReq!.review.requestNonce,
      userId: "55555555-5555-4555-8555-555555555555",
      organizationId: "66666666-6666-4666-8666-666666666666",
      personId: parsedSourceReq!.personId,
      app: parsedSourceReq!.review.app,
      chatId: "personal:77777777-7777-4777-8777-777777777777",
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 4_000,
      pendingExpiresAt: NOW_MS + 60_000,
    };
    const parsedSourceProof = parseProfileReviewSourceProof(rawSourceProof, parsedSourceReq!, sha, NOW_MS);
    expect(parsedSourceProof).toBeDefined();
    expect(parsedSourceProof).not.toBe(rawSourceProof);
    expect(Object.isFrozen(parsedSourceProof)).toBe(true);

    const protoInherited = Object.assign(Object.create({ inherited: true }), makeOwnerRequest());
    expect(parseProfileReviewOwnerRequest(protoInherited)).toBeUndefined();

    const withSymbol = makeOwnerRequest();
    (withSymbol as Record<PropertyKey, unknown>)[Symbol("tag")] = 1;
    expect(parseProfileReviewOwnerRequest(withSymbol)).toBeUndefined();

    let chatReads = 0;
    const toctouOwnerProof: Record<string, unknown> = { ...rawOwnerProof };
    Object.defineProperty(toctouOwnerProof, "chatId", {
      enumerable: true,
      get() {
        chatReads += 1;
        return chatReads === 1
          ? "personal:77777777-7777-4777-8777-777777777777"
          : "personal:88888888-8888-4888-8888-888888888888";
      },
    });
    expect(parseProfileReviewOwnerProof(toctouOwnerProof, parsedOwnerReq!, sha, NOW_MS)).toBeUndefined();

    let kindReads = 0;
    const toctouKinds: unknown[] = [];
    Object.defineProperty(toctouKinds, 0, {
      enumerable: true,
      get() {
        kindReads += 1;
        return kindReads <= 2 ? "interest" : "forged_kind";
      },
    });
    const toctouSourceReq = makeSourceRequest({
      consent: {
        ...(makeSourceRequest().consent as Record<string, unknown>),
        allowedKinds: toctouKinds,
      },
    });
    expect(parseProfileReviewSourceRequest(toctouSourceReq)).toBeUndefined();
  });

  test("cloudProfileReviewOwner and profileReviewFactory enforce the 5-minute parent-turn deadline across async Cloud responses and cap validUntil", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }

    const authority = makeRouteAuthority();
    const policy: NetworkRoutePolicy = {
      authority,
      admitUntil: NOW_MS + 180_000,
      drainUntil: NOW_MS + 240_000,
    };
    const identity = {
      userId: randomUUID(),
      organizationId: randomUUID(),
      chatId: `personal:${randomUUID()}`,
    };
    const personId = randomUUID();
    const connectionId = randomUUID();
    let clock = new SimClock(NOW_MS);
    let advanceDuringOwnerMs = 0;
    let overrideChatId: string | null = null;
    let reorderAuthority = false;

    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const raw = await req.text();
        if (path === PROFILE_REVIEW_OWNER_PATH) {
          const auth = await svcVerify(HTTP_SECRET, {
            method: "POST",
            path,
            headers: req.headers,
            body: raw,
            nowS: Math.floor(clock.now() / 1000),
          });
          if (!auth.ok) return new Response(null, { status: 401 });
          const parsedReq = parseProfileReviewOwnerRequest(JSON.parse(raw));
          if (!parsedReq) return new Response(null, { status: 400 });
          if (advanceDuringOwnerMs > 0) {
            clock.advance(advanceDuringOwnerMs);
          }
          const issueTime = clock.now();
          const proofAuthority = reorderAuthority
            ? {
                audience: parsedReq.networkAuthority.audience,
                generation: parsedReq.networkAuthority.generation,
                realmId: parsedReq.networkAuthority.realmId,
                routeId: parsedReq.networkAuthority.routeId,
                version: 1 as const,
              }
            : parsedReq.networkAuthority;
          const proof = {
            ...parsedReq,
            networkAuthority: proofAuthority,
            purpose: "network-profile-review-owner-v1",
            selectorSha256: sha256Hex(raw),
            userId: identity.userId,
            organizationId: identity.organizationId,
            chatId: overrideChatId ?? identity.chatId,
            issuedAt: issueTime,
            expiresAt: issueTime + 30_000,
          };
          const body = JSON.stringify(proof);
          return new Response(body, {
            status: 200,
            headers: await svcSign(HTTP_SECRET, {
              method: "POST",
              path,
              id: `${auth.id}:proof`,
              body,
              nowS: Math.floor(issueTime / 1000),
            }),
          });
        }
        if (path === PROFILE_REVIEW_SOURCE_PATH) {
          const auth = await svcVerify(HTTP_SECRET, {
            method: "POST",
            path,
            headers: req.headers,
            body: raw,
            nowS: Math.floor(clock.now() / 1000),
          });
          if (!auth.ok) return new Response(null, { status: 401 });
          const parsedReq = parseProfileReviewSourceRequest(JSON.parse(raw));
          if (!parsedReq) return new Response(null, { status: 400 });
          const issueTime = clock.now();
          const proof = {
            version: 1,
            purpose: "network-profile-learning-source-v1",
            requestSha256: sha256Hex(raw),
            requestNonce: parsedReq.review.requestNonce,
            userId: identity.userId,
            organizationId: identity.organizationId,
            personId: parsedReq.personId,
            app: parsedReq.review.app,
            chatId: overrideChatId ?? identity.chatId,
            issuedAt: issueTime,
            expiresAt: issueTime + 4_000,
            pendingExpiresAt: issueTime + 60_000,
          };
          const body = JSON.stringify(proof);
          return new Response(body, {
            status: 200,
            headers: await svcSign(HTTP_SECRET, {
              method: "POST",
              path,
              id: `${auth.id}:proof`,
              body,
              nowS: Math.floor(issueTime / 1000),
            }),
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    onTestFinished(async () => {
      await server.stop(true);
    });

    const options = {
      origin: server.url.origin,
      secret: HTTP_SECRET,
      development: true,
      routePolicy: policy,
      now: () => clock.now(),
    };
    const resolveOwner = cloudProfileReviewOwner(options);
    const callbacks = profileReviewFactory(options);

    if (!pgAvailable) {
      const batchId = randomUUID();
      const commandText = `accept ${batchId}.1 1 private`;
      let turnArrivedAt = NOW_MS - 299_500;
      const fakeTx = (async (strings: TemplateStringsArray) => {
        if (strings[0]?.includes("set_config")) return [];
        return [
          {
            request_hash: "e".repeat(64),
            arrived_at: new Date(turnArrivedAt),
            network_authority: authority,
            response: { outcome: "open", app: "ntwrk", memberId: "owned-member" },
            body: commandText,
          },
        ];
      }) as unknown as SQL;

      const context: SuggestionTurnIdentity = {
        personId,
        memberId: "owned-member",
        app: "ntwrk",
        channel: "blooio",
        messageId: "mem-parent-turn",
        action: "decide",
        batchId,
        commandSha256: sha256Hex(commandText),
        networkAuthority: authority,
      };

      advanceDuringOwnerMs = 600;
      expect(await resolveOwner(context, fakeTx)).toBeNull();

      clock = new SimClock(NOW_MS);
      advanceDuringOwnerMs = 0;
      turnArrivedAt = NOW_MS - 299_500;
      const bound = await callbacks.profileSuggestionIdentity(context, fakeTx);
      expect(bound).not.toBeNull();
      expect(bound!.validUntil).toBe(turnArrivedAt + 300_000);
      clock.advance(600);
      expect(bound!.valid?.()).toBe(false);
      return;
    }

    const url = await migratedDb("profile_review_hardening");
    const sql = new SQL(url);
    onTestFinished(async () => {
      await sql.close();
      await dropDb(url);
    });

    await sql`insert into platform.people(id,lowest_age,phone_hash) values(${personId},30,'hardening-phone-hash')`;
    await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${personId},'ntwrk','owned-member','active','Alex','{}')`;
    await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values('owned-member','ntwrk',${personId},'Alex',30,'nyc','active')`;

    const owner: SuggestionOwner = {
      personId,
      app: "ntwrk",
      chatId: identity.chatId,
      userId: identity.userId,
      organizationId: identity.organizationId,
    };
    const suggestion: SourceSuggestion = {
      connectionId,
      source: "gmail",
      observedAt: NOW_MS - 1_000,
      kind: "interest",
      value: "I enjoy trail running",
      tags: ["running"],
      confidence: 0.8,
      scope: "agent_private",
    };
    const seedStore = new ProfileSuggestions(sql, async () => ({ issuedAt: NOW_MS }));
    const batch = (await seedStore.propose(
      owner,
      {
        windowStart: NOW_MS - 60_000,
        windowEnd: NOW_MS,
        timezone: "America/Los_Angeles",
        allowedKinds: ["interest"],
        expiresAt: NOW_MS + 120_000,
        retainOnDisconnect: false,
        suggestions: [suggestion],
      },
      NOW_MS,
    ))!;
    expect(batch).toBeDefined();

    const commandText = `accept ${batch.id}.1 1 private`;
    const nearExpiryArrivedAt = NOW_MS - 299_500;
    await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash,network_authority)
      values('msg:blooio:near-expiry',${new Date(nearExpiryArrivedAt)},${new Date(nearExpiryArrivedAt)},'done','hardening-phone-hash',
        ${{ outcome: "open", app: "ntwrk", memberId: "owned-member" }}::jsonb,${"f".repeat(64)},${authority}::jsonb)`;
    await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
      values('in:blooio:near-expiry','ntwrk','owned-member','inbound',${commandText},${new Date(nearExpiryArrivedAt)})`;

    const context: SuggestionTurnIdentity = {
      personId,
      memberId: "owned-member",
      app: "ntwrk",
      channel: "blooio",
      messageId: "near-expiry",
      action: "decide",
      batchId: batch.id,
      commandSha256: sha256Hex(commandText),
      networkAuthority: authority,
    };

    advanceDuringOwnerMs = 600;
    expect(await sql.begin((tx) => resolveOwner(context, tx))).toBeNull();

    clock = new SimClock(NOW_MS);
    advanceDuringOwnerMs = 0;
    overrideChatId = "personal:------------------------------------";
    expect(await sql.begin((tx) => resolveOwner(context, tx))).toBeNull();

    overrideChatId = null;
    reorderAuthority = true;
    const reorderedBound = await sql.begin((tx) => resolveOwner(context, tx));
    expect(reorderedBound).toEqual({
      ...identity,
      validUntil: nearExpiryArrivedAt + 300_000,
    });
    reorderAuthority = false;

    let boundFence: { valid?: () => boolean; validUntil?: number } | null = null;
    const guardedStore = new ProfileSuggestions(
      sql,
      async (who, consent, tx) => {
        clock.advance(600);
        return callbacks.profileSuggestionAuthorization(who, consent, tx);
      },
      async (who, tx) => {
        const bound = await callbacks.profileSuggestionIdentity(context, tx);
        boundFence = bound;
        return (
          !!bound &&
          who.userId === bound.userId &&
          who.organizationId === bound.organizationId &&
          who.chatId === bound.chatId
        );
      },
      {
        now: () => clock.now(),
        valid: () => boundFence?.valid?.() ?? false,
      },
    );

    const decision = {
      batchId: batch.id,
      revision: 1,
      decisions: [{ suggestionId: batch.suggestions[0]!.id, action: "accept" as const }],
    };
    await expect(guardedStore.decide(owner, decision, clock.now())).rejects.toThrow(
      "Suggestion authority expired during transaction",
    );
    const savedFacets = (await loadSnapshot(sql, clock.now(), { app: "ntwrk", purpose: "profile_review" })).facets;
    expect(savedFacets).toHaveLength(0);
    const [pendingRow] = await sql`select value,status from platform.profile_suggestions where batch_id=${batch.id}`;
    expect(pendingRow).toMatchObject({ value: "I enjoy trail running", status: "proposed" });

    const disconnectReq: ProfileReviewDisconnectRequest = {
      version: 1,
      operation: "disconnect",
      app: "ntwrk",
      personId,
      memberId: "owned-member",
      connectionId,
      revokedEventId: "rev_hardening_1",
      requestNonce: randomUUID(),
    };
    const disconnectSha = sha256Hex(JSON.stringify(disconnectReq));
    const nonMonotonicTicks = [NOW_MS, NOW_MS, NOW_MS, NOW_MS + 6_000, NOW_MS + 1_000, NOW_MS + 1_000];
    let tickIdx = 0;
    const splitClockCallbacks = profileReviewFactory({
      origin: "https://cloud.example",
      secret: HTTP_SECRET,
      routePolicy: policy,
      now: () => nonMonotonicTicks[Math.min(tickIdx++, nonMonotonicTicks.length - 1)]!,
      fetch: async (_input, init) => {
        const id = new Headers(init?.headers).get("x-ntwrk-svc-id")!;
        const proof = {
          ...disconnectReq,
          purpose: "network-profile-review-revoked-owner-v1",
          requestSha256: disconnectSha,
          userId: identity.userId,
          organizationId: identity.organizationId,
          chatId: identity.chatId,
          connectionState: "revoked",
          revokedAt: NOW_MS - 1_000,
          issuedAt: NOW_MS,
          expiresAt: NOW_MS + 5_000,
        };
        const body = JSON.stringify(proof);
        return new Response(body, {
          status: 200,
          headers: await svcSign(HTTP_SECRET, {
            method: "POST",
            path: PROFILE_REVIEW_DISCONNECT_PROOF_PATH,
            id: `${id}:proof`,
            body,
            nowS: Math.floor(NOW_MS / 1000),
          }),
        });
      },
    });
    expect(await splitClockCallbacks.profileSuggestionRevokedOwner(disconnectReq, disconnectSha)).toBeNull();
  });

  test("profileReviewProofTransport enforces UTF-8 byte secret length, guards non-string secrets, and fails closed locally on out-of-range clocks or unserializable payloads", async () => {
    const utf8Secret32Bytes = "é".repeat(16);
    const utf8Secret30Bytes = "é".repeat(15);
    expect(new TextEncoder().encode(utf8Secret32Bytes).byteLength).toBe(32);
    expect(new TextEncoder().encode(utf8Secret30Bytes).byteLength).toBe(30);

    expect(() =>
      profileReviewProofTransport({
        origin: "https://cloud.example",
        secret: null as unknown as string,
        now: () => NOW_MS,
      }),
    ).toThrow(/trusted origin and service secret/);

    expect(() =>
      profileReviewProofTransport({
        origin: "https://cloud.example",
        secret: utf8Secret30Bytes,
        now: () => NOW_MS,
      }),
    ).toThrow(/trusted origin and service secret/);

    let fetchCalls = 0;
    let currentNow = NOW_MS;
    let responseRaw = "";

    const transport = profileReviewProofTransport({
      origin: "https://cloud.example",
      secret: utf8Secret32Bytes,
      now: () => currentNow,
      fetch: async (_input, init) => {
        fetchCalls += 1;
        const body = responseRaw;
        const headers = await svcSign(utf8Secret32Bytes, {
          method: "POST",
          path: PROFILE_REVIEW_OWNER_PATH,
          id: `${new Headers(init?.headers).get("x-ntwrk-svc-id")}:proof`,
          body,
          nowS: Math.floor(currentNow / 1000),
        });
        return new Response(body, { status: 200, headers });
      },
    });

    const ownerReq = makeOwnerRequest();

    for (const badNow of [-1_000, -1, 1_000_000_000_000_000]) {
      currentNow = badNow;
      expect(await transport(PROFILE_REVIEW_OWNER_PATH, "req-bad-clock", ownerReq)).toBeNull();
    }
    expect(fetchCalls).toBe(0);

    currentNow = NOW_MS;
    expect(await transport(PROFILE_REVIEW_OWNER_PATH, "req-undef", undefined)).toBeNull();
    expect(await transport(PROFILE_REVIEW_OWNER_PATH, "req-bigint", { bad: 1n })).toBeNull();
    expect(fetchCalls).toBe(0);

    for (const nonObjectJson of ["null", "[]", "42", '"ok"']) {
      responseRaw = nonObjectJson;
      expect(await transport(PROFILE_REVIEW_OWNER_PATH, "req-non-obj", ownerReq)).toBeNull();
    }
    expect(fetchCalls).toBe(4);

    responseRaw = JSON.stringify({ ok: true });
    const okResult = await transport(PROFILE_REVIEW_OWNER_PATH, "req-ok", ownerReq);
    expect(okResult).not.toBeNull();
    expect(okResult!.value).toEqual({ ok: true });
  });
});
