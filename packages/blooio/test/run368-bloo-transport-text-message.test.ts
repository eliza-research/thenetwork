import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-transport-text-message", () => {
  test("bloo-transport-text-message", () => {
    expect(toTransport("text_message")).toBe("sms");
    expect(toTransport("i_message")).toBe("imessage");
    expect(toTransport("rcs")).toBe("rcs");
    expect(toTransport("pigeon")).toBeUndefined();
  });
});
