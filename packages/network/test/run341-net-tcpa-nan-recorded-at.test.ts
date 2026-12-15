import { describe, expect, test } from "vitest";
import { MemoryTcpaConsentStore } from "../src/transport/tcpa-consent.ts";

describe("net-tcpa-nan-recorded-at", () => {
  test("net-tcpa-nan-recorded-at", async () => {
    const store = new MemoryTcpaConsentStore({ now: () => 1700000000000 } as never);
    const proof = await store.recordOptIn({ phone: "+15551234567", channelType: "twilio_sms", brandFamily: "peon", source: "web", optInText: "yes", atMs: NaN });
    expect(proof.recordedAtMs).toBe(1700000000000);
    const stop = await store.recordUniversalStop({ phone: "+15551234567", channelType: "twilio_sms", brandFamily: "peon", source: "sms", revocationText: "STOP", revocationPhraseKind: "keyword:stop", atMs: 1700000001000 });
    expect(stop.recordedAtMs).toBe(1700000001000);
    expect((await store.evaluateConsent("+15551234567", "twilio_sms", "peon")).allowed).toBe(false);
    const future = await store.recordOptIn({ phone: "+15557654321", channelType: "twilio_sms", brandFamily: "peon", source: "web", optInText: "yes", atMs: 1e30 });
    expect(future.recordedAtMs).toBe(1700000000000);
    const earlyStop = await store.recordUniversalStop({ phone: "+15557654321", channelType: "twilio_sms", brandFamily: "peon", source: "sms", revocationText: "STOP", revocationPhraseKind: "keyword:stop", atMs: -1 });
    expect(earlyStop.recordedAtMs).toBe(1700000000000);
    expect((await store.evaluateConsent("+15557654321", "twilio_sms", "peon")).allowed).toBe(false);
  });
});
