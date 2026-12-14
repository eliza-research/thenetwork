import { describe, expect, test } from "vitest";
import { MemoryTcpaConsentStore } from "../src/transport/tcpa-consent.ts";

describe("network-tcpa-blank-opt-in", () => {
  test("network-tcpa-blank-opt-in", async () => {
    const store = new MemoryTcpaConsentStore({ now: () => 1000 } as never); const base = { channelType: "twilio_sms" as const, brandFamily: "ntwrk" as const, source: "web", optInText: "yes" }; await expect(store.recordOptIn({ ...base, phone: "  " })).rejects.toThrow(); await expect(store.recordOptIn({ ...base, phone: "+15551234567", optInText: " " })).rejects.toThrow();
    await expect(store.recordOptIn({ ...base, phone: "+15551234567" })).resolves.toMatchObject({ action: "opt_in" });
  });
});
