import { describe, expect, test } from "vitest";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";

describe("platform-composite-invalid-options", () => {
  test("platform-composite-invalid-options", () => {
    const provider = new CompositeExternalRecProvider({ clock: { now: () => 1000 } as never, providers: [], maxCacheEntries: NaN, defaultTimeoutMs: NaN, defaultMaxResponseBytes: -1 }); const fields = provider as unknown as Record<string, number>; expect(fields.maxCacheEntries).toBe(256); expect(fields.defaultTimeoutMs).toBe(8000); expect(fields.defaultMaxResponseBytes).toBe(8 * 1024 * 1024);
    const ok = new CompositeExternalRecProvider({ clock: { now: () => 1000 } as never, providers: [], maxCacheEntries: 64, defaultTimeoutMs: 5000 }); expect((ok as unknown as Record<string, number>).maxCacheEntries).toBe(64);
  });
});
