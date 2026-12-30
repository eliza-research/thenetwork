import { describe, expect, test } from "vitest";
import {
  hashNetworkCollectionSelection,
  serializeNetworkCollectionSelection,
  type NetworkCollectionSelection,
} from "../src/svc/learning-collection-command.ts";

const VALID: NetworkCollectionSelection = {
  sources: [{ source: "gmail", connectionId: "11111111-1111-4111-8111-111111111111" }],
  windowStart: 1_760_000_000_000,
  windowEnd: 1_760_086_400_000,
  timezone: "America/New_York",
  fields: ["interest", "goal"],
  retainAcceptedOnDisconnect: true,
  pendingExpiresAt: 1_760_003_600_000,
  expiresAt: 1_760_086_400_000,
};

describe("learning-collection-command hardening", () => {
  test("serializeNetworkCollectionSelection rejects non-finite/NaN timestamps that would collide as JSON null", () => {
    expect(() => serializeNetworkCollectionSelection({ ...VALID, windowStart: Number.NaN })).toThrow(RangeError);
    expect(() => serializeNetworkCollectionSelection({ ...VALID, windowEnd: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => serializeNetworkCollectionSelection({ ...VALID, pendingExpiresAt: -1 })).toThrow(RangeError);
    expect(() => serializeNetworkCollectionSelection({ ...VALID, expiresAt: 1.5 })).toThrow(RangeError);
  });

  test("serializeNetworkCollectionSelection rejects malformed sources, fields, timezone, and retainAcceptedOnDisconnect", async () => {
    expect(() => serializeNetworkCollectionSelection({ ...VALID, sources: [] })).toThrow(RangeError);
    expect(() =>
      serializeNetworkCollectionSelection({
        ...VALID,
        sources: [{ source: "dropbox" as never, connectionId: "11111111-1111-4111-8111-111111111111" }],
      }),
    ).toThrow(RangeError);
    expect(() =>
      serializeNetworkCollectionSelection({
        ...VALID,
        sources: [{ source: "gmail", connectionId: "   " }],
      }),
    ).toThrow(RangeError);
    expect(() =>
      serializeNetworkCollectionSelection({
        ...VALID,
        sources: new Array(1) as never,
      }),
    ).toThrow(RangeError);
    expect(() =>
      serializeNetworkCollectionSelection({
        ...VALID,
        fields: ["interest", "interest"],
      }),
    ).toThrow(RangeError);
    expect(() =>
      serializeNetworkCollectionSelection({
        ...VALID,
        timezone: "America/New_York\n",
      }),
    ).toThrow(RangeError);
    expect(() =>
      serializeNetworkCollectionSelection({
        ...VALID,
        retainAcceptedOnDisconnect: "true" as never,
      }),
    ).toThrow(RangeError);
    await expect(hashNetworkCollectionSelection({ ...VALID, windowStart: Number.NaN })).rejects.toThrow(RangeError);
  });

  test("serializeNetworkCollectionSelection preserves exact canonical JSON and SHA-256 for valid selections", async () => {
    const json = serializeNetworkCollectionSelection(VALID);
    expect(JSON.parse(json)).toEqual(VALID);
    const hash = await hashNetworkCollectionSelection(VALID);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
