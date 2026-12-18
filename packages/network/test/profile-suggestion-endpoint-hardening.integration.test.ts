import { createHash, randomUUID } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { NetworkRouteAuthorityV1 } from "../../core/src/svc/contract.ts";
import {
  NETWORK_COLLECTION_MAX_WINDOW_MS,
  NETWORK_COLLECTION_RETENTION_MS,
  hashNetworkCollectionSelection,
  networkCollectionDeadline,
  parseNetworkCollectionCommand,
  parseNetworkCollectionScope,
  serializeNetworkCollectionSelection,
  type NetworkCollectionSelection,
} from "../../core/src/svc/learning-collection-command.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import {
  SUGGESTION_PATH,
  profileSuggestionEndpoint,
  type SuggestionEndpointDeps,
  type SuggestionIdentityResolver,
  type SuggestionTurnIdentity,
} from "../service/profile-suggestion-endpoint.ts";
import {
  ProfileSuggestions,
  type SourceSuggestion,
  type SuggestionAuthorization,
  type SuggestionOwner,
  type SuggestionProposal,
} from "../service/profile-suggestions.ts";
import type { NetworkRoutePolicy } from "../service/route-authority.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import {
  COLLECTION_BATCH,
  COLLECTION_COMMAND_VECTORS,
  COLLECTION_DEADLINE_VECTORS,
  COLLECTION_SCOPE,
  COLLECTION_SELECTION_SERIALIZED,
  COLLECTION_SELECTION_SHA256,
  COLLECTION_SELECTION_VECTOR,
} from "./fixtures/learning-collection-command-vectors.ts";

const NOW_MS = Date.UTC(2026, 9, 17, 12, 0, 0);
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const UTF8_32B_SECRET = "é".repeat(16);
const UTF8_30B_SECRET = "é".repeat(15);

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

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

function makePlainSelection(overrides: Record<string, unknown> = {}): NetworkCollectionSelection {
  return {
    sources: COLLECTION_SELECTION_VECTOR.sources.map((item) => ({
      source: item.source,
      connectionId: item.connectionId,
    })),
    windowStart: COLLECTION_SELECTION_VECTOR.windowStart,
    windowEnd: COLLECTION_SELECTION_VECTOR.windowEnd,
    timezone: COLLECTION_SELECTION_VECTOR.timezone,
    fields: [...COLLECTION_SELECTION_VECTOR.fields],
    retainAcceptedOnDisconnect: COLLECTION_SELECTION_VECTOR.retainAcceptedOnDisconnect,
    pendingExpiresAt: COLLECTION_SELECTION_VECTOR.pendingExpiresAt,
    expiresAt: COLLECTION_SELECTION_VECTOR.expiresAt,
    ...overrides,
  } as NetworkCollectionSelection;
}

function makeRouteAuthority(): NetworkRouteAuthorityV1 {
  return {
    version: 1,
    routeId: "suggestion-endpoint-hardening",
    generation: "gen-1",
    audience: "network-review-hardening",
    realmId: "staging-realm",
  };
}

function makeProposal(connectionId = "22222222-2222-4222-8222-222222222222", now = NOW_MS): SuggestionProposal {
  const suggestion: SourceSuggestion = {
    connectionId,
    source: "gmail",
    observedAt: now - 1_000,
    kind: "interest",
    value: "I enjoy climbing",
    tags: ["climbing"],
    confidence: 0.75,
    scope: "agent_private",
  };
  return {
    windowStart: now - 60_000,
    windowEnd: now,
    timezone: "America/Los_Angeles",
    expiresAt: now + 60_000,
    retainOnDisconnect: false,
    allowedKinds: ["interest"],
    suggestions: [suggestion],
  };
}

function makeCollectCommand(batchId: string, proposal: SuggestionProposal): string {
  const fromIso = new Date(proposal.windowStart).toISOString().replace(".000Z", "Z");
  const untilIso = new Date(proposal.windowEnd).toISOString().replace(".000Z", "Z");
  const retainWord = proposal.retainOnDisconnect ? "keep" : "delete";
  return `collect ${batchId} gmail from ${fromIso} until ${untilIso} timezone ${proposal.timezone} fields ${proposal.allowedKinds.join(",")} retain ${retainWord}`;
}

describe("spec/profileSuggestionSource.md & spec/profileSuggestionReview.md — collection command and suggestion endpoint hardening", () => {
  test("parseNetworkCollectionCommand, parseNetworkCollectionScope, and networkCollectionDeadline return frozen values and enforce Date MAX_EPOCH_MS bounds", () => {
    const maxValidReceivedAt = MAX_EPOCH_MS - NETWORK_COLLECTION_RETENTION_MS;
    expect(networkCollectionDeadline(maxValidReceivedAt, maxValidReceivedAt)).toBe(MAX_EPOCH_MS);
    expect(networkCollectionDeadline(maxValidReceivedAt, MAX_EPOCH_MS - 1)).toBe(MAX_EPOCH_MS);
    expect(networkCollectionDeadline(maxValidReceivedAt, MAX_EPOCH_MS)).toBeUndefined();
    expect(networkCollectionDeadline(maxValidReceivedAt + 1, maxValidReceivedAt + 1)).toBeUndefined();
    expect(networkCollectionDeadline(MAX_EPOCH_MS, MAX_EPOCH_MS)).toBeUndefined();
    expect(networkCollectionDeadline(0, 0)).toBeUndefined();
    expect(networkCollectionDeadline(-1, 100)).toBeUndefined();
    expect(networkCollectionDeadline(Number.NaN, NOW_MS)).toBeUndefined();
    expect(networkCollectionDeadline(NOW_MS, Number.POSITIVE_INFINITY)).toBeUndefined();

    for (const vector of COLLECTION_COMMAND_VECTORS) {
      const parsed = parseNetworkCollectionCommand(vector.text);
      if (vector.kind === "invalid") {
        expect(parsed).toBeUndefined();
      } else {
        expect(parsed?.kind).toBe(vector.kind);
        expect(Object.isFrozen(parsed)).toBe(true);
        if (parsed?.kind === "collect") {
          expect(Object.isFrozen(parsed.scope)).toBe(true);
          expect(Object.isFrozen(parsed.scope.sources)).toBe(true);
          expect(Object.isFrozen(parsed.scope.fields)).toBe(true);
        }
      }
    }

    const scope = parseNetworkCollectionScope(COLLECTION_SCOPE);
    expect(scope).toBeDefined();
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope?.sources)).toBe(true);
    expect(Object.isFrozen(scope?.fields)).toBe(true);

    for (const vector of COLLECTION_DEADLINE_VECTORS) {
      expect(networkCollectionDeadline(vector.receivedAt, vector.now)).toBe(vector.deadline);
    }
  });

  test("serializeNetworkCollectionSelection and hashNetworkCollectionSelection preserve canonical vectors while rejecting identity fields, getters, proxies, and invalid bounds", async () => {
    expect(serializeNetworkCollectionSelection(COLLECTION_SELECTION_VECTOR as unknown as NetworkCollectionSelection)).toBe(
      COLLECTION_SELECTION_SERIALIZED,
    );
    expect(
      await hashNetworkCollectionSelection(COLLECTION_SELECTION_VECTOR as unknown as NetworkCollectionSelection),
    ).toBe(COLLECTION_SELECTION_SHA256);

    const allowedDrift = makePlainSelection({ pendingExpiresAt: COLLECTION_SELECTION_VECTOR.expiresAt + 1 });
    expect(await hashNetworkCollectionSelection(allowedDrift)).toMatch(/^[0-9a-f]{64}$/u);

    let getterInvocations = 0;
    const withGetter = makePlainSelection();
    Object.defineProperty(withGetter, "windowStart", {
      enumerable: true,
      get() {
        getterInvocations += 1;
        return COLLECTION_SELECTION_VECTOR.windowStart;
      },
    });

    const withNestedGetter = makePlainSelection();
    const nestedSource: Record<string, unknown> = { source: "gmail" };
    Object.defineProperty(nestedSource, "connectionId", {
      enumerable: true,
      get() {
        getterInvocations += 1;
        return "22222222-2222-4222-8222-222222222222";
      },
    });
    (withNestedGetter as unknown as { sources: unknown[] }).sources = [nestedSource];

    const withSymbol = makePlainSelection() as unknown as Record<PropertyKey, unknown>;
    withSymbol[Symbol("extra")] = true;

    const nonPlainProto = Object.assign(Object.create({ inherited: true }), makePlainSelection());

    const extraArrayPropSources = [...makePlainSelection().sources] as unknown as Record<string, unknown>;
    extraArrayPropSources.extra = "bad";
    const withExtraArrayProp = makePlainSelection({ sources: extraArrayPropSources });

    const revokedSelection = Proxy.revocable(makePlainSelection(), {});
    revokedSelection.revoke();

    const trappingProxies = [
      new Proxy(makePlainSelection(), {
        getPrototypeOf() {
          throw new Error("proto_trap");
        },
      }),
      new Proxy(makePlainSelection(), {
        ownKeys() {
          throw new Error("own_keys_trap");
        },
      }),
      new Proxy(makePlainSelection(), {
        getOwnPropertyDescriptor() {
          throw new Error("descriptor_trap");
        },
      }),
    ];

    const invalidSelections: unknown[] = [
      null,
      undefined,
      [],
      makePlainSelection({ personId: COLLECTION_BATCH }),
      withGetter,
      withNestedGetter,
      withSymbol,
      nonPlainProto,
      withExtraArrayProp,
      revokedSelection.proxy,
      ...trappingProxies,
      makePlainSelection({ windowStart: Number.NaN }),
      makePlainSelection({ windowStart: -1 }),
      makePlainSelection({ expiresAt: MAX_EPOCH_MS + 1 }),
      makePlainSelection({ pendingExpiresAt: MAX_EPOCH_MS + 1 }),
      makePlainSelection({
        windowStart: COLLECTION_SELECTION_VECTOR.windowEnd,
        windowEnd: COLLECTION_SELECTION_VECTOR.windowEnd,
      }),
      makePlainSelection({
        windowStart: 0,
        windowEnd: NETWORK_COLLECTION_MAX_WINDOW_MS + 1,
      }),
      makePlainSelection({ timezone: "Invalid/Zone" }),
      makePlainSelection({ timezone: "America/Los_Angeles\n" }),
      makePlainSelection({ fields: ["interest", "interest"] }),
      makePlainSelection({ fields: ["health"] }),
      makePlainSelection({ sources: [] }),
      makePlainSelection({
        sources: [
          { source: "gmail", connectionId: "22222222-2222-4222-8222-222222222222" },
          { source: "gmail", connectionId: "22222222-2222-4222-8222-222222222222" },
        ],
      }),
      makePlainSelection({
        sources: [{ source: "gmail", connectionId: "not-a-uuid" }],
      }),
    ];

    for (const bad of invalidSelections) {
      expect(() => serializeNetworkCollectionSelection(bad as NetworkCollectionSelection)).toThrow(TypeError);
      await expect(hashNetworkCollectionSelection(bad as NetworkCollectionSelection)).rejects.toThrow(TypeError);
    }
    expect(getterInvocations).toBe(0);
  });

  test("profileSuggestionEndpoint enforces exact SUGGESTION_PATH prefix, URL delimiters, UTF-8 32-byte secrets, wire validation before SQL, and deep-frozen collection proposals", async () => {
    const emptyTx = (() => Promise.resolve([])) as unknown as SQL;
    let sqlBeginCalls = 0;
    const mockSql = {
      begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => {
        sqlBeginCalls += 1;
        return fn(emptyTx);
      },
    } as unknown as SQL;

    let currentSecret: string | undefined = UTF8_32B_SECRET;
    const makeDeps = (overrides: Partial<SuggestionEndpointDeps> = {}): SuggestionEndpointDeps => ({
      sql: mockSql,
      now: () => NOW_MS,
      secret: currentSecret,
      resolveIdentity: async () => null,
      ...overrides,
    });

    for (const [wrongPath, actionName] of [
      ["/internal/profile-suggestions-preview", "preview"],
      ["/internal/profile-suggestions-decide", "decide"],
      ["/internal/profile-suggestions-delete", "delete"],
      ["/internal/profile-suggestions-collect", "collect"],
      ["/wrong-30-char-prefix-endpoint/preview", "preview"],
    ] as const) {
      const body = JSON.stringify({ channel: "blooio", messageId: "m-prefix", batchId: COLLECTION_BATCH });
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: wrongPath,
        id: `m-prefix:suggestions:${actionName}`,
        body,
        nowS: Math.floor(NOW_MS / 1000),
      });
      const res = await profileSuggestionEndpoint(
        makeDeps(),
        new Request(`http://localhost${wrongPath}`, { method: "POST", headers, body }),
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
    expect(sqlBeginCalls).toBe(0);

    const badDepsRes = await profileSuggestionEndpoint(
      null as unknown as SuggestionEndpointDeps,
      new Request(`http://localhost${SUGGESTION_PATH}preview`, { method: "POST", body: "{}" }),
    );
    expect(badDepsRes.status).toBe(503);

    const revokedDeps = Proxy.revocable(makeDeps(), {});
    revokedDeps.revoke();
    const revokedDepsRes = await profileSuggestionEndpoint(
      revokedDeps.proxy,
      new Request(`http://localhost${SUGGESTION_PATH}preview`, { method: "POST", body: "{}" }),
    );
    expect(revokedDepsRes.status).toBe(503);
    expect(await revokedDepsRes.json()).toEqual({ error: "review_unavailable" });

    const throwingSecretDeps = makeDeps();
    Object.defineProperty(throwingSecretDeps, "secret", {
      enumerable: true,
      get() {
        throw new Error("secret_getter_trap");
      },
    });
    const throwingSecretRes = await profileSuggestionEndpoint(
      throwingSecretDeps,
      new Request(`http://localhost${SUGGESTION_PATH}preview`, { method: "POST", body: "{}" }),
    );
    expect(throwingSecretRes.status).toBe(503);
    expect(await throwingSecretRes.json()).toEqual({ error: "review_unavailable" });

    const revokedReq = Proxy.revocable({ url: `http://localhost${SUGGESTION_PATH}preview`, method: "POST" }, {});
    revokedReq.revoke();
    const revokedReqRes = await profileSuggestionEndpoint(makeDeps(), revokedReq.proxy as unknown as Request);
    expect(revokedReqRes.status).toBe(400);

    const badUrlRes = await profileSuggestionEndpoint(
      makeDeps(),
      { url: "://invalid-url", method: "POST", headers: new Headers() } as unknown as Request,
    );
    expect(badUrlRes.status).toBe(400);

    const validPreviewBody = JSON.stringify({ channel: "blooio", messageId: "m-url", batchId: COLLECTION_BATCH });
    const validPreviewHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: `${SUGGESTION_PATH}preview`,
      id: "m-url:suggestions:preview",
      body: validPreviewBody,
      nowS: Math.floor(NOW_MS / 1000),
    });

    for (const suffix of ["?x=1", "?", "#frag", "#"]) {
      const res = await profileSuggestionEndpoint(
        makeDeps(),
        new Request(`http://localhost${SUGGESTION_PATH}preview${suffix}`, {
          method: "POST",
          headers: validPreviewHeaders,
          body: validPreviewBody,
        }),
      );
      expect(res.status).toBe(400);
    }

    const methodRes = await profileSuggestionEndpoint(
      makeDeps(),
      new Request(`http://localhost${SUGGESTION_PATH}preview`, { method: "GET" }),
    );
    expect(methodRes.status).toBe(405);

    const oversizedRes = await profileSuggestionEndpoint(
      makeDeps(),
      new Request(`http://localhost${SUGGESTION_PATH}preview`, {
        method: "POST",
        body: "x".repeat(16 * 1024 + 1),
      }),
    );
    expect(oversizedRes.status).toBe(413);

    const badUtf8Res = await profileSuggestionEndpoint(
      makeDeps(),
      new Request(`http://localhost${SUGGESTION_PATH}preview`, {
        method: "POST",
        body: new Uint8Array([0xff, 0xfe]),
      }),
    );
    expect(badUtf8Res.status).toBe(400);

    currentSecret = UTF8_30B_SECRET;
    const shortSecretRes = await profileSuggestionEndpoint(
      makeDeps({ secret: UTF8_30B_SECRET }),
      new Request(`http://localhost${SUGGESTION_PATH}preview`, {
        method: "POST",
        headers: validPreviewHeaders,
        body: validPreviewBody,
      }),
    );
    expect(shortSecretRes.status).toBe(503);
    expect(await shortSecretRes.json()).toEqual({ error: "no_secret" });
    currentSecret = UTF8_32B_SECRET;

    for (const badAuthority of [null, {}, "invalid", { ...makeRouteAuthority(), version: 2 }]) {
      const body = JSON.stringify({
        channel: "blooio",
        messageId: "m-auth",
        batchId: COLLECTION_BATCH,
        networkAuthority: badAuthority,
      });
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: `${SUGGESTION_PATH}preview`,
        id: "m-auth:suggestions:preview",
        body,
        nowS: Math.floor(NOW_MS / 1000),
      });
      const res = await profileSuggestionEndpoint(
        makeDeps(),
        new Request(`http://localhost${SUGGESTION_PATH}preview`, { method: "POST", headers, body }),
      );
      expect(res.status).toBe(400);
    }

    const baseProposal = makeProposal();
    const collectCmd = makeCollectCommand(COLLECTION_BATCH, baseProposal);
    for (const badProposal of [
      { ...baseProposal, expiresAt: MAX_EPOCH_MS + 1 },
      { ...baseProposal, windowStart: -1 },
      { ...baseProposal, timezone: "   " },
      { ...baseProposal, timezone: "UTC\n" },
      {
        ...baseProposal,
        suggestions: [{ ...baseProposal.suggestions[0]!, confidence: 1.2 }],
      },
      {
        ...baseProposal,
        suggestions: [{ ...baseProposal.suggestions[0]!, confidence: -0.1 }],
      },
      {
        ...baseProposal,
        suggestions: [{ ...baseProposal.suggestions[0]!, observedAt: MAX_EPOCH_MS + 1 }],
      },
      {
        ...baseProposal,
        suggestions: [{ ...baseProposal.suggestions[0]!, tags: [""] }],
      },
      {
        ...baseProposal,
        suggestions: [{ ...baseProposal.suggestions[0]!, tags: ["bad\ntag"] }],
      },
    ]) {
      const body = JSON.stringify({
        channel: "blooio",
        messageId: "m-collect-wire",
        batchId: COLLECTION_BATCH,
        text: collectCmd,
        proposal: badProposal,
      });
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: `${SUGGESTION_PATH}collect`,
        id: "m-collect-wire:suggestions:collect",
        body,
        nowS: Math.floor(NOW_MS / 1000),
      });
      const res = await profileSuggestionEndpoint(
        makeDeps(),
        new Request(`http://localhost${SUGGESTION_PATH}collect`, { method: "POST", headers, body }),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_collection" });
    }
    expect(sqlBeginCalls).toBe(0);

    let capturedTurn: SuggestionTurnIdentity | undefined;
    const fakeTx = ((strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("from platform.inbound")) {
        return Promise.resolve([
          {
            sender_hash: "h1",
            response: { outcome: "open", app: "ntwrk", memberId: "m1" },
            network_authority: null,
            arrived_at: new Date(NOW_MS),
          },
        ]);
      }
      if (q.includes("from platform.people")) {
        return Promise.resolve([{ id: "33333333-3333-4333-8333-333333333333" }]);
      }
      if (q.includes("from network.messages")) {
        return Promise.resolve([{ body: collectCmd }]);
      }
      return Promise.resolve([]);
    }) as unknown as SQL;

    const validCollectBody = JSON.stringify({
      channel: "blooio",
      messageId: "m-frozen",
      batchId: COLLECTION_BATCH,
      text: collectCmd,
      proposal: baseProposal,
    });
    const validCollectHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: `${SUGGESTION_PATH}collect`,
      id: "m-frozen:suggestions:collect",
      body: validCollectBody,
      nowS: Math.floor(NOW_MS / 1000),
    });
    const frozenRes = await profileSuggestionEndpoint(
      {
        sql: { begin: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeTx) } as unknown as SQL,
        now: () => NOW_MS,
        secret: UTF8_32B_SECRET,
        resolveIdentity: async (turn) => {
          capturedTurn = turn;
          return null;
        },
      },
      new Request(`http://localhost${SUGGESTION_PATH}collect`, {
        method: "POST",
        headers: validCollectHeaders,
        body: validCollectBody,
      }),
    );
    expect(frozenRes.status).toBe(403);
    expect(capturedTurn?.collectionProposal).toBeDefined();
    expect(Object.isFrozen(capturedTurn?.collectionProposal)).toBe(true);
    expect(Object.isFrozen(capturedTurn?.collectionProposal?.allowedKinds)).toBe(true);
    expect(Object.isFrozen(capturedTurn?.collectionProposal?.suggestions)).toBe(true);
    expect(Object.isFrozen(capturedTurn?.collectionProposal?.suggestions[0])).toBe(true);
    expect(Object.isFrozen(capturedTurn?.collectionProposal?.suggestions[0]?.tags)).toBe(true);
  });

  test("profileSuggestionEndpoint fails closed (403) on malformed or proxy-trapped identity bindings, closed route admission, and malformed source grants without invoking authorizeSource or promoting facts", async () => {
    const authority = makeRouteAuthority();
    const policy: NetworkRoutePolicy = {
      authority,
      admitUntil: NOW_MS + 30_000,
      drainUntil: NOW_MS + 60_000,
    };

    const fakeTx = ((strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("from platform.inbound")) {
        return Promise.resolve([
          {
            sender_hash: "h1",
            response: { outcome: "open", app: "ntwrk", memberId: "m1" },
            network_authority: authority,
            arrived_at: new Date(NOW_MS),
          },
        ]);
      }
      if (q.includes("from platform.people")) {
        return Promise.resolve([{ id: "33333333-3333-4333-8333-333333333333" }]);
      }
      if (q.includes("from network.messages")) {
        return Promise.resolve([{ body: "show my suggestions" }]);
      }
      return Promise.resolve([]);
    }) as unknown as SQL;

    let currentNow = NOW_MS;
    let bindingFactory: () => unknown = () => null;
    let authorizeCalls = 0;

    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        profileSuggestionEndpoint(
          {
            sql: { begin: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeTx) } as unknown as SQL,
            now: () => currentNow,
            secret: UTF8_32B_SECRET,
            routePolicy: policy,
            resolveIdentity: (async () => bindingFactory()) as SuggestionIdentityResolver,
            authorizeSource: async () => {
              authorizeCalls += 1;
              return { issuedAt: currentNow };
            },
          },
          req,
        ),
    });
    onTestFinished(async () => {
      await server.stop(true);
    });

    const postPreview = async (nowForSig = currentNow) => {
      const body = JSON.stringify({
        channel: "blooio",
        messageId: "m-bind",
        batchId: COLLECTION_BATCH,
        networkAuthority: authority,
      });
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: `${SUGGESTION_PATH}preview`,
        id: "m-bind:suggestions:preview",
        body,
        nowS: Math.floor(nowForSig / 1000),
      });
      return fetch(new URL(`${SUGGESTION_PATH}preview`, server.url), {
        method: "POST",
        headers,
        body,
      });
    };

    let getterReads = 0;
    const makeGetterBinding = () => {
      const obj: Record<string, unknown> = { organizationId: "org-1", chatId: "chat-1" };
      Object.defineProperty(obj, "userId", {
        enumerable: true,
        get() {
          getterReads += 1;
          return getterReads === 1 ? "user-1" : "";
        },
      });
      return obj;
    };

    const makeSymbolBinding = () => {
      const obj: Record<PropertyKey, unknown> = { userId: "user-1", organizationId: "org-1", chatId: "chat-1" };
      obj[Symbol("secret")] = 1;
      return obj;
    };

    for (const factory of [
      () => makeAsyncRevokedProxy({ userId: "user-1", organizationId: "org-1", chatId: "chat-1" }),
      () =>
        new Proxy(
          {},
          {
            get(_t, prop) {
              return prop === "then" ? undefined : undefined;
            },
            getPrototypeOf() {
              throw new Error("binding_proto_trap");
            },
          },
        ),
      () =>
        new Proxy(
          {},
          {
            get(_t, prop) {
              return prop === "then" ? undefined : undefined;
            },
            ownKeys() {
              throw new Error("binding_own_keys_trap");
            },
          },
        ),
      () => Object.assign(Object.create({ inherited: true }), { userId: "user-1", organizationId: "org-1", chatId: "chat-1" }),
      makeGetterBinding,
      makeSymbolBinding,
      () => ({ userId: "user-1", organizationId: "org-1", chatId: "chat-1", unexpected: true }),
      () => ({ userId: "user-1", organizationId: "org-1", chatId: "chat-1", validUntil: MAX_EPOCH_MS + 1 }),
      () => ({ userId: "user-1", organizationId: "org-1", chatId: "chat-1", valid: "yes" }),
      () => ({ userId: "user-1", organizationId: "org-1", chatId: "chat-1", valid: () => false }),
      () => ({
        userId: "user-1",
        organizationId: "org-1",
        chatId: "chat-1",
        valid: () => {
          throw new Error("valid_trap");
        },
      }),
    ]) {
      bindingFactory = factory;
      const res = await postPreview();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "turn_scope_invalid" });
    }
    expect(getterReads).toBe(0);

    bindingFactory = () => ({ userId: "user-1", organizationId: "org-1", chatId: "chat-1" });
    currentNow = policy.admitUntil;
    const closedAdmitRes = await postPreview(currentNow);
    expect(closedAdmitRes.status).toBe(403);
    expect(await closedAdmitRes.json()).toEqual({ error: "turn_scope_invalid" });
    expect(authorizeCalls).toBe(0);

    if (pgAvailable) {
      const dbUrl = await migratedDb("suggestion_endpoint_grants");
      const sql = new SQL(dbUrl);
      try {
        const owner: SuggestionOwner = {
          personId: randomUUID(),
          app: "ntwrk",
          userId: "own-user",
          organizationId: "own-org",
          chatId: "own-chat",
        };
        await sql`insert into platform.people(id,lowest_age,phone_hash) values(${owner.personId},30,'hardening-grant-hash')`;
        await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${owner.personId},'ntwrk','owned-member','active','Alex','{}')`;
        await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values('owned-member','ntwrk',${owner.personId},'Alex',30,'nyc','active')`;

        const seedStore = new ProfileSuggestions(sql, async () => ({ issuedAt: NOW_MS }));
        const batch = (await seedStore.propose(owner, makeProposal("owned-conn", NOW_MS), NOW_MS))!;
        const acceptText = `accept ${batch.id}.${batch.revision} 1 private`;

        let rawGrantFactory: () => unknown = () => false;
        let grantGetterReads = 0;
        const getterGrant = () => {
          const g: Record<string, unknown> = {};
          Object.defineProperty(g, "issuedAt", {
            enumerable: true,
            get() {
              grantGetterReads += 1;
              return NOW_MS;
            },
          });
          return g;
        };

        let msgCounter = 0;
        for (const badGrantFactory of [
          () => ({}),
          () => ({ issuedAt: Number.NaN }),
          () => ({ issuedAt: -1 }),
          () => ({ issuedAt: MAX_EPOCH_MS + 1 }),
          () => ({ issuedAt: NOW_MS, extra: true }),
          getterGrant,
          () => makeAsyncRevokedProxy({ issuedAt: NOW_MS }),
          () => {
            throw new Error("grant_boom");
          },
        ]) {
          rawGrantFactory = badGrantFactory;
          msgCounter += 1;
          const messageId = `bad-grant-${msgCounter}`;
          await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash)
            values(${`msg:blooio:${messageId}`},${new Date(NOW_MS)},${new Date(NOW_MS)},'done','hardening-grant-hash',${{ outcome: "open", app: "ntwrk", memberId: "owned-member" }}::jsonb,${sha256Hex(messageId)})`;
          await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
            values(${`in:blooio:${messageId}`},'ntwrk','owned-member','inbound',${acceptText},${new Date(NOW_MS)})`;

          const body = JSON.stringify({
            channel: "blooio",
            messageId,
            batchId: batch.id,
            text: acceptText,
          });
          const headers = await svcSign(UTF8_32B_SECRET, {
            method: "POST",
            path: `${SUGGESTION_PATH}decide`,
            id: `${messageId}:suggestions:decide`,
            body,
            nowS: Math.floor(NOW_MS / 1000),
          });
          const res = await profileSuggestionEndpoint(
            {
              sql,
              now: () => NOW_MS,
              secret: UTF8_32B_SECRET,
              resolveIdentity: async () => ({
                userId: owner.userId,
                organizationId: owner.organizationId,
                chatId: owner.chatId,
              }),
              authorizeSource: (async () => rawGrantFactory()) as unknown as SuggestionAuthorization,
            },
            new Request(`http://localhost${SUGGESTION_PATH}decide`, { method: "POST", headers, body }),
          );
          expect(res.status).toBe(403);
        }
        expect(grantGetterReads).toBe(0);
        const savedFacets = (await loadSnapshot(sql, NOW_MS, { app: "ntwrk", purpose: "profile_review" })).facets;
        expect(savedFacets).toHaveLength(0);
      } finally {
        await sql.close();
        await dropDb(dbUrl);
      }
    }
  });

  test("profileSuggestionEndpoint enforces 12-digit unix-second clock bounds, cumulative monotonic progression, and post-commit preview rendering over HTTP and PostgreSQL 16", async () => {
    const emptyTx = (() => Promise.resolve([])) as unknown as SQL;
    let sqlBeginCalls = 0;
    const mockSql = {
      begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => {
        sqlBeginCalls += 1;
        return fn(emptyTx);
      },
    } as unknown as SQL;

    const previewBody = JSON.stringify({ channel: "blooio", messageId: "m-clock", batchId: COLLECTION_BATCH });

    for (const [badClock, sigNowS] of [
      [-1_000, 0],
      [NOW_MS + 0.5, Math.floor(NOW_MS / 1000)],
      [Number.NaN, Math.floor(NOW_MS / 1000)],
      [1_000_000_000_000_000, 999_999_999_999],
    ] as const) {
      const headers = await svcSign(UTF8_32B_SECRET, {
        method: "POST",
        path: `${SUGGESTION_PATH}preview`,
        id: "m-clock:suggestions:preview",
        body: previewBody,
        nowS: sigNowS,
      });
      const res = await profileSuggestionEndpoint(
        {
          sql: mockSql,
          now: () => badClock,
          secret: UTF8_32B_SECRET,
          resolveIdentity: async () => ({ userId: "u1", organizationId: "o1", chatId: "c1" }),
        },
        new Request(`http://localhost${SUGGESTION_PATH}preview`, { method: "POST", headers, body: previewBody }),
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "review_unavailable" });
    }
    expect(sqlBeginCalls).toBe(0);

    const regressedTicks = [NOW_MS, NOW_MS - 1];
    let regressedIdx = 0;
    const regressedHeaders = await svcSign(UTF8_32B_SECRET, {
      method: "POST",
      path: `${SUGGESTION_PATH}preview`,
      id: "m-clock:suggestions:preview",
      body: previewBody,
      nowS: Math.floor(NOW_MS / 1000),
    });
    const regressedRes = await profileSuggestionEndpoint(
      {
        sql: {
          begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => fn({} as SQL),
        } as unknown as SQL,
        now: () => regressedTicks[Math.min(regressedIdx++, regressedTicks.length - 1)]!,
        secret: UTF8_32B_SECRET,
        resolveIdentity: async () => ({ userId: "u1", organizationId: "o1", chatId: "c1" }),
      },
      new Request(`http://localhost${SUGGESTION_PATH}preview`, {
        method: "POST",
        headers: regressedHeaders,
        body: previewBody,
      }),
    );
    expect(regressedRes.status).toBe(503);
    expect(await regressedRes.json()).toEqual({ error: "review_unavailable" });

    if (pgAvailable) {
      const dbUrl = await migratedDb("suggestion_endpoint_monotonic");
      const sql = new SQL(dbUrl);
      try {
        const authority = makeRouteAuthority();
        const policy: NetworkRoutePolicy = {
          authority,
          admitUntil: NOW_MS + 180_000,
          drainUntil: NOW_MS + 240_000,
        };
        const owner: SuggestionOwner = {
          personId: randomUUID(),
          app: "ntwrk",
          userId: "own-user",
          organizationId: "own-org",
          chatId: "own-chat",
        };
        await sql`insert into platform.people(id,lowest_age,phone_hash) values(${owner.personId},30,'hardening-monotonic-hash')`;
        await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${owner.personId},'ntwrk','owned-member','active','Alex','{}')`;
        await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values('owned-member','ntwrk',${owner.personId},'Alex',30,'nyc','active')`;

        const insertTurn = async (messageId: string, bodyText: string) => {
          await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash,network_authority)
            values(${`msg:blooio:${messageId}`},${new Date(NOW_MS)},${new Date(NOW_MS)},'done','hardening-monotonic-hash',${{ outcome: "open", app: "ntwrk", memberId: "owned-member" }}::jsonb,${sha256Hex(messageId)},${authority}::jsonb)`;
          await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
            values(${`in:blooio:${messageId}`},'ntwrk','owned-member','inbound',${bodyText},${new Date(NOW_MS)})`;
        };

        let postCommitJump = false;
        let activeNow = NOW_MS;
        const origBegin = sql.begin.bind(sql);
        let beginDepth = 0;
        const wrappedSql = new Proxy(sql, {
          get(target, prop, receiver) {
            if (prop === "begin") {
              return async (fn: (tx: SQL) => Promise<unknown>) => {
                beginDepth += 1;
                const isSecondTopLevelBegin = postCommitJump && beginDepth === 2;
                const result = await origBegin(fn);
                if (isSecondTopLevelBegin) {
                  activeNow = NOW_MS + 60_000;
                }
                return result;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });

        const server = await serveHttp({
          hostname: "127.0.0.1",
          port: 0,
          fetch: (req) =>
            profileSuggestionEndpoint(
              {
                sql: wrappedSql,
                now: () => activeNow,
                secret: UTF8_32B_SECRET,
                routePolicy: policy,
                resolveIdentity: async () => ({
                  userId: owner.userId,
                  organizationId: owner.organizationId,
                  chatId: owner.chatId,
                }),
                authorizeSource: async () => ({ issuedAt: NOW_MS }),
              },
              req,
            ),
        });
        onTestFinished(async () => {
          await server.stop(true);
        });

        const postAction = async (action: string, messageId: string, batchId: string, extra: Record<string, unknown> = {}) => {
          const path = `${SUGGESTION_PATH}${action}`;
          const body = JSON.stringify({
            channel: "blooio",
            messageId,
            batchId,
            networkAuthority: authority,
            ...extra,
          });
          const headers = await svcSign(UTF8_32B_SECRET, {
            method: "POST",
            path,
            id: `${messageId}:suggestions:${action}`,
            body,
            nowS: Math.floor(activeNow / 1000),
          });
          const res = await fetch(new URL(path, server.url), { method: "POST", headers, body });
          return { status: res.status, json: (await res.json()) as Record<string, unknown> };
        };

        const batchId = randomUUID();
        const proposal = makeProposal(randomUUID(), NOW_MS);
        const collectCmd = makeCollectCommand(batchId, proposal);
        await insertTurn("collect-post-commit", collectCmd);

        postCommitJump = true;
        beginDepth = 0;
        activeNow = NOW_MS;
        const collected = await postAction("collect", "collect-post-commit", batchId, {
          text: collectCmd,
          proposal,
        });
        expect(collected.status).toBe(200);
        expect(collected.json.kind).toBe("preview");

        postCommitJump = false;
        activeNow = NOW_MS;
        await insertTurn("preview-after-collect", "show my suggestions");
        const previewed = await postAction("preview", "preview-after-collect", batchId);
        expect(previewed.status).toBe(200);

        const editCmd = `edit ${batchId}.1 1: I enjoy outdoor climbing`;
        await insertTurn("edit-collected", editCmd);
        const edited = await postAction("decide", "edit-collected", batchId, { text: editCmd });
        expect(edited.status).toBe(200);
        expect(edited.json.kind).toBe("preview");

        const acceptCmd = `accept ${batchId}.2 1 private`;
        await insertTurn("accept-collected", acceptCmd);
        const accepted = await postAction("decide", "accept-collected", batchId, { text: acceptCmd });
        expect(accepted.status).toBe(200);
        expect(accepted.json.kind).toBe("saved");

        const deleteCmd = `delete ${batchId}`;
        await insertTurn("delete-collected", deleteCmd);
        const deleted = await postAction("delete", "delete-collected", batchId, { text: deleteCmd });
        expect(deleted.status).toBe(200);
        expect(deleted.json.kind).toBe("deleted");
      } finally {
        await sql.close();
        await dropDb(dbUrl);
      }
    }
  });
});
