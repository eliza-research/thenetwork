import { describe, expect, it } from "vitest";
import { signSendGridPayload, signStripePayload, signSvixPayload } from "../src/webhooks.ts";
describe("webhook signing timestamps", () => {
  it("emits and signs whole seconds", () => {
    expect(signStripePayload("s", 1_700_000_000.5, "{}")).toBe(signStripePayload("s", 1_700_000_000, "{}"));
    expect(signStripePayload("s", 1_700_000_000.5, "{}")).toContain("t=1700000000,");
    expect(signSvixPayload("s", "msg1", 1_700_000_000.5, "{}")).toBe(signSvixPayload("s", "msg1", 1_700_000_000, "{}"));
    expect(signSendGridPayload(1_700_000_000.5, "{}", "secret")).toBe(signSendGridPayload(1_700_000_000, "{}", "secret"));
  });
});
