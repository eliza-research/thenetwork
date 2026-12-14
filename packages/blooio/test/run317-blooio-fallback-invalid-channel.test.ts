import { describe, expect, test } from "vitest";
import { selectFallbackChannel } from "../src/adapters/blooio-adapter.ts";

describe("blooio-fallback-invalid-channel", () => {
  test("blooio-fallback-invalid-channel", () => {
    expect(selectFallbackChannel("carrier_pigeon" as never)).toBe("imessage");
    expect(selectFallbackChannel("sms", { unavailable: ["sms"], fallbackOrder: ["carrier_pigeon", "rcs"] as never })).toBe("rcs");
  });
});
