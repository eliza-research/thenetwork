import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MemoryTcpaConsentStore, type TcpaConsentProofRecord } from "../src/transport/tcpa-consent.ts";

describe("TCPA consent proof immutability, timestamp, and idempotency integrity", () => {
  const base = {
    phone: "+15551234567",
    channelType: "twilio_sms" as const,
    brandFamily: "career" as const,
    source: "web_double_opt_in",
  };

  it("freezes stored proof records so callers cannot mutate universal STOP proofs in memory", async () => {
    const store = new MemoryTcpaConsentStore(new SimClock(1_700_000_000_000));
    const optIn = await store.recordOptIn({ ...base, optInText: "I agree" });
    const stop = await store.recordUniversalStop({
      ...base,
      revocationText: "STOP",
      revocationPhraseKind: "standard_keyword",
      atMs: 1_700_000_001_000,
    });

    expect(Object.isFrozen(optIn)).toBe(true);
    expect(Object.isFrozen(stop)).toBe(true);

    const proofs = await store.listProofs(base.phone);
    expect(proofs).toHaveLength(2);
    expect(Object.isFrozen(proofs[1])).toBe(true);
    expect(() => {
      (proofs[1] as { action: TcpaConsentProofRecord["action"] }).action = "opt_in";
    }).toThrow(TypeError);
    expect((await store.evaluateConsent(base.phone, base.channelType, base.brandFamily)).allowed).toBe(false);
  });

  it("rejects non-finite and out-of-range Date timestamps before recording proofs", async () => {
    const store = new MemoryTcpaConsentStore(new SimClock(1_700_000_000_000));
    for (const badAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 9e15]) {
      await expect(
        store.recordOptIn({ ...base, optInText: "I agree", atMs: badAt }),
      ).rejects.toThrow("tcpa_invalid_timestamp");
    }
    expect(await store.listProofs(base.phone)).toEqual([]);
  });

  it("detects idempotency conflicts on ipAddress, sessionId, and omitted wordingVersion", async () => {
    const store = new MemoryTcpaConsentStore(new SimClock(1_700_000_000_000));
    const first = await store.recordOptIn({
      ...base,
      idempotencyKey: "k1",
      optInText: "I agree",
      ipAddress: "203.0.113.1",
      sessionId: "sess-1",
      wordingVersion: "v1",
    });

    // Exact replay succeeds
    expect(
      await store.recordOptIn({
        ...base,
        idempotencyKey: "k1",
        optInText: "I agree",
        ipAddress: "203.0.113.1",
        sessionId: "sess-1",
        wordingVersion: "v1",
      }),
    ).toBe(first);

    // Differing ipAddress, sessionId, or omitted wordingVersion must conflict
    await expect(
      store.recordOptIn({
        ...base,
        idempotencyKey: "k1",
        optInText: "I agree",
        ipAddress: "203.0.113.2",
        sessionId: "sess-1",
        wordingVersion: "v1",
      }),
    ).rejects.toThrow("tcpa_idempotency_conflict");

    await expect(
      store.recordOptIn({
        ...base,
        idempotencyKey: "k1",
        optInText: "I agree",
        ipAddress: "203.0.113.1",
        sessionId: "sess-2",
        wordingVersion: "v1",
      }),
    ).rejects.toThrow("tcpa_idempotency_conflict");

    await expect(
      store.recordOptIn({
        ...base,
        idempotencyKey: "k1",
        optInText: "I agree",
        ipAddress: "203.0.113.1",
        sessionId: "sess-1",
      }),
    ).rejects.toThrow("tcpa_idempotency_conflict");
  });
});
