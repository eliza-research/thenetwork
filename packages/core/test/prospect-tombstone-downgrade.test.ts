import { describe, expect, it } from "vitest";
import { ExternalProspectCache } from "../src/externalMatchmaker.ts";

const secret = "test-hmac-secret-at-least-16";
const now = Date.UTC(2026, 11, 13);

describe("prospect tombstone downgrade", () => {
  it("a temporary purge does not lift a permanent opt-out", () => {
    const cache = new ExternalProspectCache(secret);
    cache.purgeWithSuppression("hash-a", "stopped", now, true);
    cache.purgeWithSuppression("hash-a", "declined", now + 1000, false);
    expect(cache.exportSnapshot().tombstones.find((t) => t.dedupeHash === "hash-a")?.permanent).toBe(true);
  });

  it("an earlier expiry does not shorten a later suppression", () => {
    const cache = new ExternalProspectCache(secret);
    const later = cache.purgeWithSuppression("hash-b", "declined", now, false);
    cache.purgeWithSuppression("hash-b", "declined", now - 86_400_000, false);
    expect(cache.exportSnapshot().tombstones.find((t) => t.dedupeHash === "hash-b")?.suppressUntilMs).toBe(later?.suppressUntilMs);
  });

  it("fromSnapshot keeps the strongest duplicate tombstone", () => {
    const cache = ExternalProspectCache.fromSnapshot({
      prospects: [],
      personaLocks: {},
      tombstones: [
        { dedupeHash: "hash-c", city: "nyc", reason: "stopped", suppressedAtMs: now, permanent: true },
        {
          dedupeHash: "hash-c",
          city: "nyc",
          reason: "declined",
          suppressedAtMs: now + 1000,
          suppressUntilMs: now + 86_400_000,
          permanent: false,
        },
      ],
    }, secret, { nowMs: now + 2000 });
    expect(cache.exportSnapshot().tombstones.find((t) => t.dedupeHash === "hash-c")?.permanent).toBe(true);
  });
});
