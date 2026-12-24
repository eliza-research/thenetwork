import { describe, expect, it } from "vitest";
import { ExternalProspectCache } from "../src/externalMatchmaker.ts";

const secret = "test-hmac-secret-at-least-16";
const now = Date.UTC(2026, 11, 13);
const afterExpiry = now + 3650 * 86_400_000;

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

  it("a temporary write under another dedupe hash does not lift a permanent phone tombstone", () => {
    const cache = new ExternalProspectCache(secret);
    cache.purgeWithSuppression("hash-d2", "stopped", now, true, { phoneHash: "phone-p", city: "nyc" });
    cache.purgeWithSuppression("hash-d1", "declined", now + 1000, false, { phoneHash: "phone-p", city: "nyc" });
    expect(cache.isSuppressed("hash-other", "phone-p", afterExpiry)).toBe(true);
    expect(cache.isSuppressed("hash-d2", undefined, afterExpiry)).toBe(true);
  });

  it("a permanent write under another dedupe hash keeps both dedupe hashes suppressed", () => {
    const cache = new ExternalProspectCache(secret);
    cache.purgeWithSuppression("hash-d2", "declined", now, false, { phoneHash: "phone-p", city: "nyc" });
    cache.purgeWithSuppression("hash-d1", "stopped", now + 1000, true, { phoneHash: "phone-p", city: "nyc" });
    expect(cache.isSuppressed("hash-d2", undefined, now + 2000)).toBe(true);
    expect(cache.isSuppressed("hash-d1", undefined, afterExpiry)).toBe(true);
    expect(cache.isSuppressed("hash-other", "phone-p", afterExpiry)).toBe(true);
  });

  it("cross-dedupe phone tombstones survive a snapshot round-trip", () => {
    const cache = new ExternalProspectCache(secret);
    cache.purgeWithSuppression("hash-d2", "stopped", now, true, { phoneHash: "phone-p", city: "nyc" });
    cache.purgeWithSuppression("hash-d1", "declined", now + 1000, false, { phoneHash: "phone-p", city: "nyc" });
    const restored = ExternalProspectCache.fromSnapshot(cache.exportSnapshot(), secret, { nowMs: now + 2000 });
    expect(restored.isSuppressed("hash-other", "phone-p", afterExpiry)).toBe(true);
    expect(restored.isSuppressed("hash-d2", undefined, afterExpiry)).toBe(true);
    expect(restored.isSuppressed("hash-d1", undefined, now + 2000)).toBe(true);
  });

  it("a permanent tombstone without a phone hash is carried into the phone index by a later temporary write", () => {
    const cache = new ExternalProspectCache(secret);
    cache.purgeWithSuppression("hash-e", "stopped", now, true);
    cache.purgeWithSuppression("hash-e", "declined", now + 1000, false, { phoneHash: "phone-e", city: "nyc" });
    expect(cache.isSuppressed("hash-other", "phone-e", afterExpiry)).toBe(true);
    expect(cache.isSuppressed("hash-e", undefined, afterExpiry)).toBe(true);
    const restored = ExternalProspectCache.fromSnapshot(cache.exportSnapshot(), secret, { nowMs: now + 2000 });
    expect(restored.isSuppressed("hash-other", "phone-e", afterExpiry)).toBe(true);
  });

  it("a permanent write without a phone hash upgrades the phone index entry inherited from the weaker tombstone", () => {
    const cache = new ExternalProspectCache(secret);
    cache.purgeWithSuppression("hash-f", "declined", now, false, { phoneHash: "phone-f", city: "nyc" });
    cache.purgeWithSuppression("hash-f", "stopped", now + 1000, true);
    expect(cache.isSuppressed("hash-other", "phone-f", afterExpiry)).toBe(true);
    expect(cache.isSuppressed("hash-f", undefined, afterExpiry)).toBe(true);
  });

  it("fromSnapshot upgrades the phone index when a permanent duplicate without a phone hash follows a temporary phone entry", () => {
    const cache = ExternalProspectCache.fromSnapshot({
      prospects: [],
      personaLocks: {},
      tombstones: [
        {
          dedupeHash: "hash-g",
          phoneHash: "phone-g",
          city: "nyc",
          reason: "declined",
          suppressedAtMs: now,
          suppressUntilMs: now + 86_400_000,
          permanent: false,
        },
        { dedupeHash: "hash-g", city: "nyc", reason: "stopped", suppressedAtMs: now + 1000, permanent: true },
      ],
    }, secret, { nowMs: now + 2000 });
    expect(cache.isSuppressed("hash-other", "phone-g", afterExpiry)).toBe(true);
    expect(cache.isSuppressed("hash-g", undefined, afterExpiry)).toBe(true);
  });

  it("an expired temporary dedupe tombstone does not answer false when a permanent phone tombstone survives", () => {
    const cache = new ExternalProspectCache(secret);
    cache.purgeWithSuppression("hash-d2", "stopped", now, true, { phoneHash: "phone-p", city: "nyc" });
    cache.purgeWithSuppression("hash-d1", "declined", now + 1000, false, { phoneHash: "phone-p", city: "nyc" });
    // Combined-identifier query: the expired hash-d1 entry must not mask the
    // permanent phone tombstone for the same person.
    expect(cache.isSuppressed("hash-d1", "phone-p", afterExpiry)).toBe(true);

    // Same state restored from a snapshot whose temporary entry comes first,
    // so hash-d1 itself stays temporary in the dedupe index.
    const restored = ExternalProspectCache.fromSnapshot({
      prospects: [],
      personaLocks: {},
      tombstones: [
        {
          dedupeHash: "hash-d1",
          phoneHash: "phone-p",
          city: "nyc",
          reason: "declined",
          suppressedAtMs: now,
          suppressUntilMs: now + 86_400_000,
          permanent: false,
        },
        { dedupeHash: "hash-d2", phoneHash: "phone-p", city: "nyc", reason: "stopped", suppressedAtMs: now + 1000, permanent: true },
      ],
    }, secret, { nowMs: now + 2000 });
    expect(restored.isSuppressed("hash-d1", "phone-p", afterExpiry)).toBe(true);
  });
});
