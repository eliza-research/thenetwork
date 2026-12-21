import { describe, expect, test } from "vitest";
import {
  parseApprovedRelayPhotos,
  parseNetworkRouteAuthorityV1,
  RELAY_PHOTO_CONSENT_TTL_MS,
} from "../src/svc/contract.ts";

const VALID_AUTHORITY = {
  version: 1,
  routeId: "owned-route",
  generation: "generation-1",
  audience: "network-staging",
  realmId: "staging",
} as const;

function makeValidPhoto(overrides: Record<string, unknown> = {}) {
  const consentedAt = 1_700_000_000_000;
  return {
    version: 1,
    app: "ntwrk",
    itemId: "item-1",
    threadId: "thread-1",
    senderMemberId: "mem-sender",
    recipientMemberId: "mem-recipient",
    photoId: "ph_0123456789abcdef01234567",
    sha256: "a".repeat(64),
    bytes: 4096,
    contentType: "image/jpeg",
    consentId: "consent-1",
    consentedAt,
    reviewId: "review-1",
    reviewedAt: consentedAt + 1_000,
    policyVersion: "v1",
    expiresAt: consentedAt + RELAY_PHOTO_CONSENT_TTL_MS,
    ...overrides,
  };
}

describe("svc/contract parser hardening", () => {
  test("parseNetworkRouteAuthorityV1 rejects getter TOCTOU without invoking getter", () => {
    let reads = 0;
    const spoofed = { ...VALID_AUTHORITY };
    Object.defineProperty(spoofed, "routeId", {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return reads === 1 ? "owned-route" : "escalated-route";
      },
    });
    expect(parseNetworkRouteAuthorityV1(spoofed)).toBeUndefined();
    expect(reads).toBe(0);
  });

  test("parseNetworkRouteAuthorityV1 rejects non-plain objects and hidden/symbol properties", () => {
    const dateSpoof = Object.assign(new Date(), VALID_AUTHORITY);
    expect(parseNetworkRouteAuthorityV1(dateSpoof)).toBeUndefined();

    const withHidden = { ...VALID_AUTHORITY };
    Object.defineProperty(withHidden, "hidden", {
      value: "smuggled",
      enumerable: false,
    });
    expect(parseNetworkRouteAuthorityV1(withHidden)).toBeUndefined();

    const withSymbol = { ...VALID_AUTHORITY, [Symbol("extra")]: 1 };
    expect(parseNetworkRouteAuthorityV1(withSymbol)).toBeUndefined();

    const nullProto = Object.assign(Object.create(null), VALID_AUTHORITY);
    const parsed = parseNetworkRouteAuthorityV1(nullProto);
    expect(parsed).toEqual(VALID_AUTHORITY);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  test("parseApprovedRelayPhotos rejects getter TOCTOU, non-plain objects, hidden keys, and getter array slots", () => {
    let fieldReads = 0;
    const getterPhoto = makeValidPhoto();
    Object.defineProperty(getterPhoto, "sha256", {
      enumerable: true,
      configurable: true,
      get() {
        fieldReads += 1;
        return fieldReads === 1 ? "a".repeat(64) : "b".repeat(64);
      },
    });
    expect(parseApprovedRelayPhotos([getterPhoto])).toBeUndefined();
    expect(fieldReads).toBe(0);

    const mapPhoto = Object.assign(new Map(), makeValidPhoto());
    expect(parseApprovedRelayPhotos([mapPhoto])).toBeUndefined();

    const hiddenPhoto = makeValidPhoto();
    Object.defineProperty(hiddenPhoto, "extra", {
      value: true,
      enumerable: false,
    });
    expect(parseApprovedRelayPhotos([hiddenPhoto])).toBeUndefined();

    const symPhoto = { ...makeValidPhoto(), [Symbol("x")]: 1 };
    expect(parseApprovedRelayPhotos([symPhoto])).toBeUndefined();

    let slotReads = 0;
    const getterArr: unknown[] = [];
    Object.defineProperty(getterArr, "0", {
      enumerable: true,
      configurable: true,
      get() {
        slotReads += 1;
        return makeValidPhoto();
      },
    });
    getterArr.length = 1;
    expect(parseApprovedRelayPhotos(getterArr)).toBeUndefined();
    expect(slotReads).toBe(0);
  });

  test("parseApprovedRelayPhotos returns deeply frozen immutable identity array and accepts null-prototype objects", () => {
    const nullProtoPhoto = Object.assign(Object.create(null), makeValidPhoto());
    const parsed = parseApprovedRelayPhotos([nullProtoPhoto]);
    expect(parsed).toBeDefined();
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed![0])).toBe(true);
  });
});
