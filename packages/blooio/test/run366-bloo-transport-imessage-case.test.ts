import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-transport-imessage-case", () => {
  test("bloo-transport-imessage-case", () => {
    expect(toTransport("iMessage")).toBe("imessage");
    expect(toTransport("SMS")).toBe("sms");
    expect(toTransport("rcs")).toBe("rcs");
    expect(toTransport("pigeon")).toBeUndefined();
  });
});
