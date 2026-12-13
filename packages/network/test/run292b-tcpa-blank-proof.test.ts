import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MemoryTcpaConsentStore } from "../src/transport/tcpa-consent.ts";

describe("TCPA blank proof input", () => {
  test("blank phone, blank text, and NaN time are refused", async () => {
    const store = new MemoryTcpaConsentStore(new SimClock(1_700_000_000_000));
    const base = {
      phone: "+15551234567",
      channelType: "twilio_sms" as const,
      brandFamily: "peon" as const,
      source: "web_double_opt_in",
      optInText: "I agree to receive texts",
    };
    await expect(store.recordOptIn({ ...base, phone: "  " })).rejects.toThrow("tcpa_proof_input_invalid");
    await expect(store.recordOptIn({ ...base, optInText: " " })).rejects.toThrow("tcpa_proof_input_invalid");
    await expect(store.recordOptIn({ ...base, atMs: NaN })).rejects.toThrow("tcpa_proof_input_invalid");
    await expect(store.recordOptIn(base)).resolves.toBeDefined();
    expect(await store.listProofs(base.phone)).toHaveLength(1);
  });
});
