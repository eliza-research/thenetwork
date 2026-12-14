import { describe, expect, test } from "vitest";
import { MemoryTcpaConsentStore } from "../src/transport/tcpa-consent.ts";

describe("network-tcpa-list-proofs-alias", () => {
  test("network-tcpa-list-proofs-alias", async () => {
    const store = new MemoryTcpaConsentStore({ now: () => 1000 } as never); await store.recordOptIn({ phone: "+15551234567", channelType: "twilio_sms", brandFamily: "ntwrk", source: "web", optInText: "yes" }); const proofs = await store.listProofs("+15551234567"); (proofs[0] as { action: string }).action = "universal_stop"; expect((await store.listProofs("+15551234567"))[0]?.action).toBe("opt_in");
    expect((await store.evaluateConsent("+15551234567", "twilio_sms", "ntwrk")).allowed).toBe(true);
  });
});
