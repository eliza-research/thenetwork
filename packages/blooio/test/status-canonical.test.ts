import { describe, expect, test } from "vitest";
import { toStatus, toTransport } from "../src/blooio/client.ts";

describe("blooio transport/status canonicalization", () => {
  test("lower-case values still parse", () => {
    expect(toTransport("sms")).toBe("sms");
    expect(toStatus("delivered")).toBe("delivered");
  });
  test("capitalized and padded values are read", () => {
    expect(toTransport("SMS")).toBe("sms");
    expect(toTransport(" iMessage ")).toBe("imessage");
    expect(toStatus("Delivered")).toBe("delivered");
    expect(toStatus(" READ ")).toBe("read");
  });
  test("unknown values keep the fallback", () => {
    expect(toTransport("carrier_pigeon")).toBeUndefined();
    expect(toStatus("teleported")).toBe("queued");
    expect(toStatus("teleported", "failed")).toBe("failed");
  });
});
