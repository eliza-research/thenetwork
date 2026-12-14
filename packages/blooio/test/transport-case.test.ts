import { describe, expect, test } from "vitest";
import { toTransport } from "../src/blooio/client.ts";

describe("toTransport case forms", () => {
  test("a capitalised protocol names the same transport", () => {
    expect(toTransport("iMessage")).toBe("imessage");
    expect(toTransport("SMS")).toBe("sms");
    expect(toTransport("Rcs")).toBe("rcs");
    expect(toTransport(" Pending ")).toBe("pending");
  });

  test("canonical and unknown values keep their reading", () => {
    expect(toTransport("imessage")).toBe("imessage");
    expect(toTransport("unknown")).toBe("unknown");
    expect(toTransport("whatsapp")).toBeUndefined();
    expect(toTransport(undefined)).toBeUndefined();
  });
});
