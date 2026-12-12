import { expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MemoryTcpaConsentStore } from "../src/transport/tcpa-consent.ts";

test("reusing an idempotency key for a different consent event fails closed", async () => {
  const store = new MemoryTcpaConsentStore(new SimClock(1_700_000_000_000));
  const base = {
    phone: "+15551234567",
    channelType: "twilio_sms" as const,
    brandFamily: "peon" as const,
    source: "web_double_opt_in",
  };
  await store.recordOptIn({ ...base, idempotencyKey: "same-key", optInText: "I agree to receive texts" });
  await expect(
    store.recordUniversalStop({
      ...base,
      idempotencyKey: "same-key",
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
