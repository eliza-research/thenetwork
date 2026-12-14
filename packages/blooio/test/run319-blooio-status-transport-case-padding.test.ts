import { describe, expect, test } from "vitest";
import { toStatus, toTransport } from "../src/blooio/client.ts";

describe("blooio-status-transport-case-padding", () => {
  test("blooio-status-transport-case-padding", () => {
    expect(toStatus(" Delivered ")).toBe("delivered");
    expect(toStatus("FAILED")).toBe("failed");
    expect(toTransport(" SMS ")).toBe("sms");
    expect(toStatus("unknown-ish")).toBe("queued");
    expect(toTransport("whatsapp")).toBeUndefined();
  });
});
