import { expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MemoryTcpaConsentStore } from "../src/transport/tcpa-consent.ts";

test.each(["same-key", ""])("reusing key %j for a different consent event fails closed", async (idempotencyKey) => {
  const store = new MemoryTcpaConsentStore(new SimClock(1_700_000_000_000));
  const base = {
    phone: "+15551234567",
    channelType: "twilio_sms" as const,
    brandFamily: "career" as const,
    source: "web_double_opt_in",
  };
  await store.recordOptIn({ ...base, idempotencyKey, optInText: "I agree to receive texts" });
  await expect(
    store.recordUniversalStop({
      ...base,
      idempotencyKey,
      revocationText: "STOP",
      revocationPhraseKind: "standard_keyword",
    }),
  ).rejects.toThrow("tcpa_idempotency_conflict");
  expect(await store.listProofs(base.phone)).toHaveLength(1);
  expect((await store.evaluateConsent(base.phone, base.channelType, base.brandFamily)).allowed).toBe(true);
  await store.recordUniversalStop({
    ...base,
    idempotencyKey: "stop-key",
    revocationText: "STOP",
    revocationPhraseKind: "standard_keyword",
  });
  expect((await store.evaluateConsent(base.phone, base.channelType, base.brandFamily)).allowed).toBe(false);
});

test("a replay after reconsent cannot acknowledge a later STOP as the original one", async () => {
  const clock = new SimClock(1_700_000_000_000);
  const store = new MemoryTcpaConsentStore(clock);
  const base = { phone: "+15551234567", channelType: "twilio_sms", brandFamily: "career" } as const;
  const stop = {
    ...base,
    source: "inbound:twilio_sms:standard_keyword",
    idempotencyKey: "first-stop",
    revocationText: "STOP",
    revocationPhraseKind: "keyword:stop",
  };
  const first = await store.recordUniversalStop({ ...stop, atMs: clock.now() });
  clock.advance(100);
  await store.recordOptIn({ ...base, source: "web_double_opt_in", optInText: "I agree" });
  clock.advance(100);
  expect(await store.recordUniversalStop({ ...stop, phone: "(555) 123-4567" })).toEqual(first);
  const later = { ...stop, atMs: clock.now() };
  await expect(store.recordUniversalStop(later)).rejects.toThrow("tcpa_idempotency_conflict");
  expect(await store.listProofs(base.phone)).toHaveLength(2);
  await store.recordUniversalStop({ ...later, idempotencyKey: "new-stop" });
  expect((await store.evaluateConsent(base.phone, base.channelType, base.brandFamily)).allowed).toBe(false);
});
