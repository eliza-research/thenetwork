import { describe, expect, test } from "vitest";
import { OtpService } from "../src/otp.ts";

describe("platform-otp-limit-ceiling", () => {
  test("platform-otp-limit-ceiling", () => {
    const s = new OtpService({} as never, { name: "x", send: async () => ({}) }, { hashKey: "k", limits: { ttlMs: 1e308 } });
    expect(s.limits.ttlMs).toBeLessThanOrEqual(1_000_000_000_000);
  });
});
