import { describe, expect, test } from "vitest";
import { lockPlatformSuppression, discardPendingPlatformStop } from "../src/runtime/platform-suppression.ts";

describe("core-suppression-blank-phonehash", () => {
  test("core-suppression-blank-phonehash", async () => {
    { const calls = []; const tx = (s, ...v) => { calls.push(v); return Promise.resolve([{ present: false }]); }; await expect(lockPlatformSuppression(tx as never, "  ")).rejects.toThrow(/phone hash/); await expect(discardPendingPlatformStop(tx as never, "")).rejects.toThrow(/phone hash/); expect(calls).toHaveLength(0); }
    { const calls = []; const tx = (s, ...v) => { calls.push(v); return Promise.resolve([{ present: false }]); }; await lockPlatformSuppression(tx as never, "abc123"); expect(calls).toHaveLength(1); }
    { const calls = []; const tx = (s, ...v) => { calls.push(v); return Promise.resolve([{ present: false }]); }; await lockPlatformSuppression(tx as never, " abc123 "); expect(calls[0]).toContain("platform-suppression:abc123"); }
  });
});
