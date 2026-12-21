import { describe, expect, test } from "vitest";
import {
  parseLearningCollectionSelection,
  parseLearningConsentContextProof,
  parseLearningConsentContextRequest,
  type LearningConsentContextRequest,
} from "../src/svc/learning-consent-context.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_REQ = "c".repeat(64);
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";

const AUTHORITY = {
  version: 1 as const,
  routeId: "owned-route",
  generation: "gen-1",
  audience: "network-staging",
  realmId: "staging",
};

function makeSelection() {
  return {
    windowStart: 1_700_000_000_000,
    windowEnd: 1_700_086_400_000,
    timezone: "America/New_York",
    fields: ["interest", "goal"] as const,
    sources: [{ source: "gmail" as const, connectionId: UUID_2 }],
    retainAcceptedOnDisconnect: false,
    pendingExpiresAt: 1_700_090_000_000,
    expiresAt: 1_700_100_000_000,
  };
}

function makeRequest(withSelection = true): LearningConsentContextRequest {
  const base = {
    version: 1 as const,
    purpose: "network_profile_learning_v1" as const,
    review: {
      version: 1 as const,
      channel: "blooio" as const,
      messageId: "msg-1",
      action: "collect" as const,
      batchId: UUID_2,
      app: "ntwrk" as const,
      memberId: "mem-1",
      commandSha256: SHA_A,
      networkAuthority: { ...AUTHORITY },
      requestNonce: UUID_1,
    },
    selectionSha256: SHA_B,
  };
  return withSelection ? { ...base, selection: makeSelection() as unknown as LearningConsentContextRequest["selection"] } : base;
}

function makeProof(now: number, overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    purpose: "network-learning-membership-v1",
    requestSha256: SHA_REQ,
    requestNonce: UUID_1,
    channel: "blooio",
    messageId: "msg-1",
    commandSha256: SHA_A,
    networkAuthority: { ...AUTHORITY },
    personId: UUID_3,
    app: "ntwrk",
    memberId: "mem-1",
    selectionSha256: SHA_B,
    collectionExpiresAt: 1_700_100_000_000,
    issuedAt: now,
    expiresAt: now + 10_000,
    ...overrides,
  };
}

describe("learning-consent-context parser hardening", () => {
  test("parseLearningConsentContextProof rejects toJSON-spoofed networkAuthority and accepts reordered keys", () => {
    const now = 1_700_050_000_000;
    const req = makeRequest(true);

    const spoofedAuthority = {
      version: 1,
      routeId: "escalated-route",
      generation: "gen-evil",
      audience: "network-prod",
      realmId: "prod",
      toJSON() {
        return { ...AUTHORITY };
      },
    };
    expect(
      parseLearningConsentContextProof(
        makeProof(now, { networkAuthority: spoofedAuthority }),
        req,
        SHA_REQ,
        now,
      ),
    ).toBeUndefined();

    const reorderedAuthority = {
      realmId: AUTHORITY.realmId,
      audience: AUTHORITY.audience,
      generation: AUTHORITY.generation,
      routeId: AUTHORITY.routeId,
      version: AUTHORITY.version,
    };
    const parsed = parseLearningConsentContextProof(
      makeProof(now, { networkAuthority: reorderedAuthority }),
      req,
      SHA_REQ,
      now,
    );
    expect(parsed).toBeDefined();
    expect(parsed!.networkAuthority).toEqual(AUTHORITY);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed!.networkAuthority)).toBe(true);
  });

  test("parseLearningConsentContextRequest rejects getter TOCTOU, non-plain objects, and hidden keys, and freezes output", () => {
    let selectionReads = 0;
    const baseReq = makeRequest(false);
    const getterReq: Record<string, unknown> = { ...baseReq };
    Object.defineProperty(getterReq, "selection", {
      enumerable: true,
      configurable: true,
      get() {
        selectionReads += 1;
        return selectionReads <= 2 ? makeSelection() : { tampered: true };
      },
    });
    expect(parseLearningConsentContextRequest(getterReq)).toBeUndefined();
    expect(selectionReads).toBe(0);

    const withHidden = { ...baseReq };
    Object.defineProperty(withHidden, "hidden", { value: 1, enumerable: false });
    expect(parseLearningConsentContextRequest(withHidden)).toBeUndefined();

    const dateReq = Object.assign(new Date(), baseReq);
    expect(parseLearningConsentContextRequest(dateReq)).toBeUndefined();

    const valid = parseLearningConsentContextRequest(makeRequest(true));
    expect(valid).toBeDefined();
    expect(Object.isFrozen(valid)).toBe(true);
    expect(Object.isFrozen(valid!.selection)).toBe(true);
  });

  test("parseLearningConsentContextProof rejects getter TOCTOU and hidden/symbol properties without invoking getters", () => {
    const now = 1_700_050_000_000;
    const req = makeRequest(true);
    let personReads = 0;
    const getterProof: Record<string, unknown> = makeProof(now);
    Object.defineProperty(getterProof, "personId", {
      enumerable: true,
      configurable: true,
      get() {
        personReads += 1;
        return personReads === 1 ? UUID_3 : "99999999-9999-4999-8999-999999999999";
      },
    });
    expect(parseLearningConsentContextProof(getterProof, req, SHA_REQ, now)).toBeUndefined();
    expect(personReads).toBe(0);

    const symProof = { ...makeProof(now), [Symbol("extra")]: true };
    expect(parseLearningConsentContextProof(symProof, req, SHA_REQ, now)).toBeUndefined();
  });

  test("parseLearningCollectionSelection rejects getter array slots, non-plain sources, and freezes output", () => {
    let slotReads = 0;
    const badFields: unknown[] = [];
    Object.defineProperty(badFields, "0", {
      enumerable: true,
      configurable: true,
      get() {
        slotReads += 1;
        return "interest";
      },
    });
    badFields.length = 1;
    expect(
      parseLearningCollectionSelection({ ...makeSelection(), fields: badFields }),
    ).toBeUndefined();
    expect(slotReads).toBe(0);

    const mapSource = Object.assign(new Map(), {
      source: "gmail",
      connectionId: UUID_2,
    });
    expect(
      parseLearningCollectionSelection({ ...makeSelection(), sources: [mapSource] }),
    ).toBeUndefined();

    const parsed = parseLearningCollectionSelection(makeSelection());
    expect(parsed).toBeDefined();
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed!.fields)).toBe(true);
    expect(Object.isFrozen(parsed!.sources)).toBe(true);
    expect(Object.isFrozen(parsed!.sources[0])).toBe(true);
  });
});
