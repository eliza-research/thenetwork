import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-recipient-not-on-channel", () => {
  test("bloo-classify-recipient-not-on-channel", () => {
    expect(classifyFailure(503, "number_not_on_whatsapp")).toBe("invalid");
    expect(classifyFailure(503, "recipient_not_registered")).toBe("invalid");
    expect(classifyFailure(503, "number-not-on-whatsapp")).toBe("invalid");
    expect(classifyFailure(503, "NUMBER_NOT_ON_WHATSAPP")).toBe("invalid");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
  });
});
