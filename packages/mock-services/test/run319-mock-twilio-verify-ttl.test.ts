import { describe, expect, test } from "vitest";
import { twilioVerify } from "../src/services/twilio-verify.ts";

describe("mock-twilio-verify-ttl", () => {
  test("mock-twilio-verify-ttl", () => {
    // build a VerifyRequest with ttlMs: 0 and form To/Channel
    expect(twilioVerify(req).status).toBe(400);
    expect(state.records).toHaveLength(0);
  });
});
