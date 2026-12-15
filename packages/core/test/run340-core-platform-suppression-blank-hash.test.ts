import { describe, expect, test } from "vitest";
import { discardPendingPlatformStop, lockPlatformSuppression } from "../src/runtime/platform-suppression.ts";

describe("core-platform-suppression-blank-hash", () => {
  test("core-platform-suppression-blank-hash", async () => {
    const calls: unknown[] = []; const tx = ((...a: unknown[]) => { calls.push(a); return Promise.resolve([]); }) as never; await expect(lockPlatformSuppression(tx, "  ")).rejects.toThrow(/phone hash/); await discardPendingPlatformStop(tx, ""); expect(calls).toHaveLength(0);
    await lockPlatformSuppression(tx, "abc123"); expect(calls).toHaveLength(1);
  });
});
