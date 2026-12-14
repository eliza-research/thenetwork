import { describe, expect, test } from "vitest";
import { signSvixPayload } from "../src/webhooks.ts"; import { createHmac } from "node:crypto";

describe("mock-svix-base64url-secret", () => {
  test("mock-svix-base64url-secret", () => {
    const key = Buffer.from([0xfb, 0xff, 0xbe]);
    const expected = `v1,${createHmac("sha256", key).update("msg_1.1700000000.{}").digest("base64")}`;
    expect(signSvixPayload("whsec_-_--", "msg_1", 1700000000, "{}")).toBe(expected);
    expect(signSvixPayload("whsec_+/++", "msg_1", 1700000000, "{}")).toBe(expected);
  });
});
