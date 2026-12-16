import { describe, expect, test } from "vitest";
import { MultiChannelTransportRouter } from "../src/transport/router.ts";

describe("net-router-sender-pool-copy", () => {
  test("net-router-sender-pool-copy", () => {
    const router = new MultiChannelTransportRouter({ clock: { now: () => 0 }, consentStore: {}, leakGuard: {}, adapters: [] } as never);
    const pool = router.getSenderPool("peon") as { phoneNumber: string }; const original = pool.phoneNumber;
    pool.phoneNumber = "+10000000000";
    expect(router.getSenderPool("peon").phoneNumber).toBe(original);
  });
});
