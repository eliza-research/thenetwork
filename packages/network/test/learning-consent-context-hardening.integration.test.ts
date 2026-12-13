import { createHash, randomUUID } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { NetworkRouteAuthorityV1 } from "../../core/src/svc/contract.ts";
import {
  NETWORK_COLLECTION_MAX_WINDOW_MS,
  NETWORK_COLLECTION_RETENTION_MS,
  hashNetworkCollectionSelection,
  type NetworkCollectionSelection,
} from "../../core/src/svc/learning-collection-command.ts";
import {
  LEARNING_CONSENT_CONTEXT_PATH,
  NETWORK_LEARNING_ENTRY_SELECTION_SHA256,
  learningSelectionMatchesStoredCommand,
  parseLearningCollectionSelection,
  parseLearningConsentContextProof,
  parseLearningConsentContextRequest,
  type LearningConsentContextRequest,
} from "../../core/src/svc/learning-consent-context.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { learningConsentContextEndpoint } from "../service/learning-consent-context-endpoint.ts";
import type { NetworkRoutePolicy } from "../service/route-authority.ts";

const NOW_MS = Date.UTC(2026, 11, 13, 9, 40, 0);
const HTTP_SECRET = "learning-consent-hardening-fixture-secret-0123";

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

function makeRouteAuthority(): NetworkRouteAuthorityV1 {
  return {
    version: 1,
    routeId: "route-learning-consent-hardening",
    generation: "gen-learning-1",
    audience: "network-learning-staging",
    realmId: "staging",
  };
}

function makeSelection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sources: [
      {
        source: "gmail",
        connectionId: "22222222-2222-4222-8222-222222222222",
      },
    ],
    windowStart: Date.UTC(2026, 11, 1, 0, 0, 0),
    windowEnd: Date.UTC(2026, 11, 8, 0, 0, 0),
    timezone: "America/Los_Angeles",
    fields: ["interest", "goal"],
    retainAcceptedOnDisconnect: false,
    pendingExpiresAt: NOW_MS + 60_000,
    expiresAt: NOW_MS + NETWORK_COLLECTION_RETENTION_MS,
    ...overrides,
  };
}

function makeReview(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const batchId = "11111111-1111-4111-8111-111111111111";
  return {
    version: 1,
    channel: "blooio",
    messageId: "msg_learning_consent_1",
    app: "ntwrk",
    memberId: "owned-member",
    batchId,
    action: "collect",
    commandSha256: sha256Hex(`collect ${batchId}`),
    networkAuthority: makeRouteAuthority(),
    requestNonce: "33333333-3333-4333-8333-333333333333",
    ...overrides,
  };
}

function makeContextRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    purpose: "network_profile_learning_v1",
    review: makeReview(),
    selectionSha256: NETWORK_LEARNING_ENTRY_SELECTION_SHA256,
    ...overrides,
  };
}

describe("spec/profileSuggestionSource.md & spec/models/profile_learning.md — learning consent context hardening", () => {
  test("parseLearningConsentContextProof accepts RFC 8259 key-reordered networkAuthority while rejecting toJSON spoofing, unvalidated requests, non-string requestSha256, and negative timestamps", () => {
    const validReq = parseLearningConsentContextRequest(makeContextRequest())!;
    expect(validReq).toBeDefined();
    const reqSha = "a".repeat(64);
    const baseProof = {
      version: 1 as const,
      purpose: "network-learning-membership-v1" as const,
      requestSha256: reqSha,
      requestNonce: validReq.review.requestNonce,
      channel: validReq.review.channel,
      messageId: validReq.review.messageId,
      commandSha256: validReq.review.commandSha256,
      networkAuthority: validReq.review.networkAuthority,
      personId: "44444444-4444-4444-8444-444444444444",
      app: validReq.review.app,
      memberId: validReq.review.memberId,
      selectionSha256: validReq.selectionSha256,
      collectionExpiresAt: NOW_MS + NETWORK_COLLECTION_RETENTION_MS,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 30_000,
    };

    expect(parseLearningConsentContextProof(baseProof, validReq, reqSha, NOW_MS)).toBeDefined();

    const sortedAuthority = {
      audience: validReq.review.networkAuthority.audience,
      generation: validReq.review.networkAuthority.generation,
      realmId: validReq.review.networkAuthority.realmId,
      routeId: validReq.review.networkAuthority.routeId,
      version: 1 as const,
    };
    const reorderedParsed = parseLearningConsentContextProof(
      { ...baseProof, networkAuthority: sortedAuthority },
      validReq,
      reqSha,
      NOW_MS,
    );
    expect(reorderedParsed).toBeDefined();
    expect(reorderedParsed?.networkAuthority).toEqual(validReq.review.networkAuthority);

    const toJsonSpoofAuthority = {
      injected: "evil",
      toJSON() {
        return validReq.review.networkAuthority;
      },
    };
    expect(
      parseLearningConsentContextProof(
        { ...baseProof, networkAuthority: toJsonSpoofAuthority },
        validReq,
        reqSha,
        NOW_MS,
      ),
    ).toBeUndefined();

    expect(() =>
      parseLearningConsentContextProof(baseProof, null as unknown as LearningConsentContextRequest, reqSha, NOW_MS),
    ).not.toThrow();
    expect(
      parseLearningConsentContextProof(baseProof, null as unknown as LearningConsentContextRequest, reqSha, NOW_MS),
    ).toBeUndefined();

    const forgedActionReq = {
      ...validReq,
      review: { ...validReq.review, action: "decide" },
    } as unknown as LearningConsentContextRequest;
    expect(parseLearningConsentContextProof({ ...baseProof }, forgedActionReq, reqSha, NOW_MS)).toBeUndefined();

    const forgedSelectionReq = {
      ...validReq,
      selection: { ...makeSelection(), timezone: "Invalid/Zone" },
    } as unknown as LearningConsentContextRequest;
    expect(parseLearningConsentContextProof({ ...baseProof }, forgedSelectionReq, reqSha, NOW_MS)).toBeUndefined();

    expect(
      parseLearningConsentContextProof(baseProof, validReq, [reqSha] as unknown as string, NOW_MS),
    ).toBeUndefined();
    const throwingDigest = {
      toString() {
        throw new Error("digest_to_string_trap");
      },
    };
    expect(() =>
      parseLearningConsentContextProof(baseProof, validReq, throwingDigest as unknown as string, NOW_MS),
    ).not.toThrow();
    expect(
      parseLearningConsentContextProof(baseProof, validReq, throwingDigest as unknown as string, NOW_MS),
    ).toBeUndefined();

    expect(
      parseLearningConsentContextProof(
        {
          ...baseProof,
          issuedAt: -10_000,
          expiresAt: -1_000,
          collectionExpiresAt: 0,
        },
        validReq,
        reqSha,
        -5_000,
      ),
    ).toBeUndefined();
  });

  test("parseLearningConsentContextRequest rejects non-string review channel or app coercion and explicit undefined selection while enforcing strict lowercase hex digests", async () => {
    expect(parseLearningConsentContextRequest(makeContextRequest())).toBeDefined();

    const rawSelection = makeSelection() as unknown as NetworkCollectionSelection;
    const selectionSha256 = await hashNetworkCollectionSelection(rawSelection);
    expect(
      parseLearningConsentContextRequest(
        makeContextRequest({
          selection: rawSelection,
          selectionSha256,
        }),
      ),
    ).toBeDefined();

    for (const badReview of [
      makeReview({ channel: ["blooio"] }),
      makeReview({ app: ["ntwrk"] }),
      makeReview({ action: ["collect"] }),
      makeReview({ commandSha256: "A".repeat(64) }),
      makeReview({
        channel: {
          [Symbol.toPrimitive]() {
            throw new Error("channel_coercion_trap");
          },
        },
      }),
      makeReview({
        app: {
          toString() {
            return "ntwrk";
          },
        },
      }),
    ]) {
      const candidate = makeContextRequest({ review: badReview });
      expect(() => parseLearningConsentContextRequest(candidate)).not.toThrow();
      expect(parseLearningConsentContextRequest(candidate)).toBeUndefined();
    }

    expect(
      parseLearningConsentContextRequest(makeContextRequest({ selectionSha256: "A".repeat(64) })),
    ).toBeUndefined();
    expect(
      parseLearningConsentContextRequest(makeContextRequest({ selection: undefined })),
    ).toBeUndefined();
  });

  test("parseLearningCollectionSelection and learningSelectionMatchesStoredCommand enforce non-negative <=31-day windows, valid IANA timezones, and strict eight-key DTO membership", () => {
    const start = Date.UTC(2026, 11, 1, 0, 0, 0);
    const end = Date.UTC(2026, 11, 8, 0, 0, 0);
    const batchId = "11111111-1111-4111-8111-111111111111";
    const storedCommand =
      `collect ${batchId} gmail from 2026-12-01T00:00:00Z until 2026-12-08T00:00:00Z ` +
      "timezone America/Los_Angeles fields interest,goal retain delete";
    const validSelection = makeSelection({ windowStart: start, windowEnd: end });

    const parsedSelection = parseLearningCollectionSelection(validSelection);
    expect(parsedSelection).toBeDefined();
    expect(
      learningSelectionMatchesStoredCommand(parsedSelection!, storedCommand, batchId, NOW_MS, NOW_MS),
    ).toBe(true);

    for (const invalidSelection of [
      makeSelection({ windowStart: end, windowEnd: end }),
      makeSelection({ windowStart: end, windowEnd: start }),
      makeSelection({ windowStart: start, windowEnd: start + NETWORK_COLLECTION_MAX_WINDOW_MS + 1 }),
      makeSelection({ windowStart: -60_000, windowEnd: 0 }),
      makeSelection({ pendingExpiresAt: -1 }),
      makeSelection({ expiresAt: -1 }),
      makeSelection({ timezone: "" }),
      makeSelection({ timezone: "Invalid/Zone" }),
      makeSelection({ timezone: " America/Los_Angeles" }),
      makeSelection({ timezone: "America/Los_Angeles " }),
      makeSelection({ timezone: "UTC\ninjected" }),
      makeSelection({ timezone: "A".repeat(101) }),
      makeSelection({ fields: [["interest"]] }),
      makeSelection({
        sources: [
          {
            source: ["gmail"],
            connectionId: "22222222-2222-4222-8222-222222222222",
          },
        ],
      }),
    ]) {
      expect(parseLearningCollectionSelection(invalidSelection)).toBeUndefined();
    }

    expect(() =>
      learningSelectionMatchesStoredCommand(
        null as unknown as NetworkCollectionSelection,
        storedCommand,
        batchId,
        NOW_MS,
        NOW_MS,
      ),
    ).not.toThrow();
    expect(
      learningSelectionMatchesStoredCommand(
        null as unknown as NetworkCollectionSelection,
        storedCommand,
        batchId,
        NOW_MS,
        NOW_MS,
      ),
    ).toBe(false);

    const badConnectionSelection = {
      ...parsedSelection!,
      sources: [{ source: "gmail" as const, connectionId: "not-a-valid-uuid" }],
    };
    expect(
      learningSelectionMatchesStoredCommand(badConnectionSelection, storedCommand, batchId, NOW_MS, NOW_MS),
    ).toBe(false);

    const identityInjectedSelection = {
      ...parsedSelection!,
      personId: "44444444-4444-4444-8444-444444444444",
    } as unknown as NetworkCollectionSelection;
    expect(
      learningSelectionMatchesStoredCommand(identityInjectedSelection, storedCommand, batchId, NOW_MS, NOW_MS),
    ).toBe(false);
  });

  test("learning-consent-context parsers reject non-plain prototypes, symbol keys, and getter TOCTOU across nested review and selection arrays while returning deep-frozen clones", async () => {
    const rawSelection = makeSelection();
    const rawSelectionSha = await hashNetworkCollectionSelection(rawSelection as unknown as NetworkCollectionSelection);
    const rawRequest = makeContextRequest({
      selection: rawSelection,
      selectionSha256: rawSelectionSha,
    });

    const parsedRequest = parseLearningConsentContextRequest(rawRequest);
    expect(parsedRequest).toBeDefined();
    expect(parsedRequest).not.toBe(rawRequest);
    expect(Object.isFrozen(parsedRequest)).toBe(true);
    expect(Object.isFrozen(parsedRequest!.review)).toBe(true);
    expect(Object.isFrozen(parsedRequest!.review.networkAuthority)).toBe(true);
    expect(Object.isFrozen(parsedRequest!.selection)).toBe(true);
    expect(Object.isFrozen(parsedRequest!.selection!.fields)).toBe(true);
    expect(Object.isFrozen(parsedRequest!.selection!.sources)).toBe(true);
    expect(Object.isFrozen(parsedRequest!.selection!.sources[0])).toBe(true);

    (rawSelection.fields as string[]).push("availability_pattern");
    (rawSelection.sources as { connectionId: string }[])[0]!.connectionId =
      "99999999-9999-4999-8999-999999999999";
    expect(parsedRequest!.selection!.fields).toEqual(["interest", "goal"]);
    expect(parsedRequest!.selection!.sources[0]!.connectionId).toBe(
      "22222222-2222-4222-8222-222222222222",
    );

    const reqSha = "b".repeat(64);
    const rawProof = {
      version: 1,
      purpose: "network-learning-membership-v1",
      requestSha256: reqSha,
      requestNonce: parsedRequest!.review.requestNonce,
      channel: parsedRequest!.review.channel,
      messageId: parsedRequest!.review.messageId,
      commandSha256: parsedRequest!.review.commandSha256,
      networkAuthority: { ...parsedRequest!.review.networkAuthority },
      personId: "44444444-4444-4444-8444-444444444444",
      app: parsedRequest!.review.app,
      memberId: parsedRequest!.review.memberId,
      selectionSha256: parsedRequest!.selectionSha256,
      collectionExpiresAt: NOW_MS + NETWORK_COLLECTION_RETENTION_MS,
      issuedAt: NOW_MS,
      expiresAt: NOW_MS + 30_000,
    };
    const parsedProof = parseLearningConsentContextProof(rawProof, parsedRequest!, reqSha, NOW_MS);
    expect(parsedProof).toBeDefined();
    expect(parsedProof).not.toBe(rawProof);
    expect(Object.isFrozen(parsedProof)).toBe(true);
    expect(Object.isFrozen(parsedProof!.networkAuthority)).toBe(true);

    const protoInstance = Object.assign(Object.create({ inherited: true }), makeContextRequest());
    expect(parseLearningConsentContextRequest(protoInstance)).toBeUndefined();

    const withSymbol = makeContextRequest();
    (withSymbol as Record<symbol, unknown>)[Symbol("extra")] = 1;
    expect(parseLearningConsentContextRequest(withSymbol)).toBeUndefined();

    let getterCalls = 0;
    const getterRequest = makeContextRequest();
    Object.defineProperty(getterRequest, "purpose", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "network_profile_learning_v1";
      },
    });
    expect(parseLearningConsentContextRequest(getterRequest)).toBeUndefined();
    expect(getterCalls).toBe(0);

    const getterFields = ["interest"];
    Object.defineProperty(getterFields, "0", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "interest";
      },
    });
    expect(parseLearningCollectionSelection(makeSelection({ fields: getterFields }))).toBeUndefined();
    expect(getterCalls).toBe(0);

    const getterSourceEntry = {
      source: "gmail",
      connectionId: "22222222-2222-4222-8222-222222222222",
    };
    Object.defineProperty(getterSourceEntry, "source", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "gmail";
      },
    });
    expect(parseLearningCollectionSelection(makeSelection({ sources: [getterSourceEntry] }))).toBeUndefined();
    expect(getterCalls).toBe(0);

    const emptyAccessorRequest = makeContextRequest();
    Object.defineProperty(emptyAccessorRequest, "purpose", {
      enumerable: true,
      get: undefined,
      set: undefined,
    });
    expect(parseLearningConsentContextRequest(emptyAccessorRequest)).toBeUndefined();
  });

  test("learningConsentContextEndpoint enforces cumulative monotonic clock snapshots, fails closed on out-of-range clocks, and denies held phones or non-string review coercion over SQL and HTTP", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }

    const authority = makeRouteAuthority();
    const policy: NetworkRoutePolicy = {
      authority,
      admitUntil: NOW_MS + 120_000,
      drainUntil: NOW_MS + 180_000,
    };
    const personId = randomUUID();
    const batchId = randomUUID();
    const requestNonce = randomUUID();
    const messageId = "consent-hardening-msg";
    const commandText = `collect ${batchId}`;
    const validRequestBody = {
      version: 1 as const,
      purpose: "network_profile_learning_v1" as const,
      selectionSha256: NETWORK_LEARNING_ENTRY_SELECTION_SHA256,
      review: {
        version: 1 as const,
        channel: "blooio" as const,
        messageId,
        app: "ntwrk" as const,
        memberId: "owned-member",
        batchId,
        action: "collect" as const,
        commandSha256: sha256Hex(commandText),
        networkAuthority: authority,
        requestNonce,
      },
    };

    let currentClock = () => NOW_MS;
    let phoneHold: string | null = null;
    let sqlInstance: SQL;

    if (!pgAvailable) {
      const makeFakeTx = () => {
        const tag = (async (first: unknown) => {
          if (!Array.isArray(first) || !("raw" in first)) return first;
          const q = first.join(" ");
          if (q.includes("set_config")) return [];
          if (q.includes("a.birth_date as ab_birth_date") && !q.includes("from platform.matching_ages")) return [];
          if (q.includes("select p.id from platform.inbound")) return [{ id: personId }];
          if (q.includes("select id from platform.people")) return [{ id: personId }];
          if (q.includes("select n.id from network.members")) return [{ id: "owned-member" }];
          if (q.includes("from platform.matching_ages a")) {
            return [{ member_id: "owned-member", matching_age: 30, age_missing: false }];
          }
          if (q.includes("select i.request_hash")) {
            return [
              {
                request_hash: "e".repeat(64),
                arrived_at: new Date(NOW_MS - 1_000),
                network_authority: authority,
                response: { outcome: "open", app: "ntwrk", memberId: "owned-member" },
                body: commandText,
              },
            ];
          }
          if (q.includes("from platform.phone_identities")) {
            return [{ e164: "+12125550100", hold: phoneHold }];
          }
          if (q.includes("from platform.consent_events")) return [];
          return [];
        }) as unknown as SQL;
        return tag;
      };
      sqlInstance = {
        begin: async <T>(fn: (tx: SQL) => Promise<T>) => fn(makeFakeTx()),
      } as unknown as SQL;
    } else {
      const url = await migratedDb("learning_consent_context_hardening");
      const pgSql = new SQL(url);
      onTestFinished(async () => {
        await pgSql.close();
        await dropDb(url);
      });

      await pgSql`insert into platform.people(id,lowest_age,phone_hash) values(${personId},30,'consent-hardening-hash')`;
      await pgSql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile)
        values(${personId},'ntwrk','owned-member','active','Alex','{}')`;
      await pgSql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status)
        values('owned-member','ntwrk',${personId},'Alex',30,'nyc','active')`;
      await pgSql`insert into platform.phone_identities(e164,person_id,verified_at,method)
        values('+12125550100',${personId},${new Date(NOW_MS)},'inbound_message')`;
      await pgSql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash,network_authority)
        values(${`msg:blooio:${messageId}`},${new Date(NOW_MS - 1_000)},${new Date(NOW_MS - 1_000)},'done','consent-hardening-hash',
          ${{ outcome: "open", app: "ntwrk", memberId: "owned-member" }}::jsonb,${"f".repeat(64)},${authority}::jsonb)`;
      await pgSql`insert into network.messages(id,app_id,member_id,direction,body,ts)
        values(${`in:blooio:${messageId}`},'ntwrk','owned-member','inbound',${commandText},${new Date(NOW_MS - 1_000)})`;
      sqlInstance = pgSql;
    }

    const server = await serveHttp({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        learningConsentContextEndpoint(
          {
            sql: sqlInstance,
            now: () => currentClock(),
            secret: HTTP_SECRET,
            routePolicy: policy,
            reviewEnabled: true,
          },
          req,
        ),
    });
    onTestFinished(async () => {
      await server.stop(true);
    });

    const postSigned = async (payload: unknown, signAtMs = NOW_MS) => {
      const body = JSON.stringify(payload);
      const nonce =
        (payload as { review?: { requestNonce?: string } })?.review?.requestNonce ?? requestNonce;
      const msgId =
        (payload as { review?: { messageId?: string } })?.review?.messageId ?? messageId;
      const headers = await svcSign(HTTP_SECRET, {
        method: "POST",
        path: LEARNING_CONSENT_CONTEXT_PATH,
        id: `${msgId}:learning-consent:${nonce}`,
        body,
        nowS: Math.floor(signAtMs / 1000),
      });
      return fetch(new URL(LEARNING_CONSENT_CONTEXT_PATH, server.url), {
        method: "POST",
        headers,
        body,
      });
    };

    const baselineRes = await postSigned(validRequestBody);
    expect(baselineRes.status).toBe(200);
    const baselineRaw = await baselineRes.text();
    expect(
      await svcVerify(HTTP_SECRET, {
        method: "POST",
        path: LEARNING_CONSENT_CONTEXT_PATH,
        headers: baselineRes.headers,
        body: baselineRaw,
        nowS: Math.floor(NOW_MS / 1000),
      }),
    ).toEqual({
      ok: true,
      id: `${messageId}:learning-consent:${requestNonce}:proof`,
    });

    const coercedChannelPayload = {
      ...validRequestBody,
      review: {
        ...validRequestBody.review,
        channel: ["blooio"],
      },
    };
    const coercedRes = await postSigned(coercedChannelPayload);
    expect(coercedRes.status).toBe(400);

    for (const badNow of [-1_000, -1, 1_000_000_000_000_000]) {
      currentClock = () => badNow;
      const outOfRangeRes = await postSigned(validRequestBody, NOW_MS);
      expect(outOfRangeRes.status).toBe(503);
      expect(await outOfRangeRes.json()).toEqual({ error: "unavailable" });
    }

    const splitTicks = [
      NOW_MS,
      NOW_MS + 130_000,
      NOW_MS + 1_000,
      NOW_MS + 1_000,
      NOW_MS + 1_000,
      NOW_MS + 1_000,
      NOW_MS + 1_000,
    ];
    let splitIdx = 0;
    currentClock = () => splitTicks[Math.min(splitIdx++, splitTicks.length - 1)]!;
    const splitRes = await postSigned(validRequestBody, NOW_MS);
    expect(splitRes.status).toBe(403);
    expect(await splitRes.json()).toEqual({ error: "turn_scope_invalid" });

    const signSpikeTicks = [
      NOW_MS,
      NOW_MS + 100,
      NOW_MS + 200,
      NOW_MS + 300,
      NOW_MS + 400,
      NOW_MS + 500,
      NOW_MS + 35_000,
      NOW_MS + 600,
      NOW_MS + 600,
    ];
    let spikeIdx = 0;
    currentClock = () => signSpikeTicks[Math.min(spikeIdx++, signSpikeTicks.length - 1)]!;
    const spikeRes = await postSigned(validRequestBody, NOW_MS);
    expect(spikeRes.status).toBe(403);
    expect(await spikeRes.json()).toEqual({ error: "turn_scope_invalid" });

    currentClock = () => NOW_MS;
    if (!pgAvailable) {
      phoneHold = "recycled_number";
      const heldRes = await postSigned(validRequestBody, NOW_MS);
      expect(heldRes.status).toBe(403);
      phoneHold = null;
    } else {
      await sqlInstance`update platform.phone_identities set hold='recycled_number' where person_id=${personId}`;
      const heldRes = await postSigned(validRequestBody, NOW_MS);
      expect(heldRes.status).toBe(403);
      await sqlInstance`update platform.phone_identities set hold=null where person_id=${personId}`;
    }
  });
});
