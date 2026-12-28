import { describe, expect, test } from "vitest";
import {
  DAY,
  DEFAULT_MATCHMAKER_REGISTRY,
  ExternalProspectCache,
  buildFriendshipMeetupOpenerScript,
  buildLoveOpenerScript,
  computeProspectHmacHash,
  type ExternalProspectCacheSnapshot,
} from "../src/index.ts";

const HMAC_SECRET = "synthetic-tombstone-copy-test-secret-2026";

describe("ExternalProspectCache strongest suppression tombstone (#3222)", () => {
  test("never downgrades a permanent STOP tombstone to a temporary expiry tombstone", async () => {
    const cache = new ExternalProspectCache(HMAC_SECRET);
    const dedupeHash = await computeProspectHmacHash(HMAC_SECRET, "hinge:user-stop-1");
    const phoneHash = await computeProspectHmacHash(HMAC_SECRET, "+12125550199");
    const t0 = Date.UTC(2026, 11, 1, 12, 0, 0);

    const permanent = cache.purgeWithSuppression(dedupeHash, "stopped", t0, true, { phoneHash, city: "nyc" });
    expect(permanent?.permanent).toBe(true);
    expect(permanent?.reason).toBe("stopped");
    expect(permanent?.suppressUntilMs).toBeUndefined();

    // A later non-permanent expiry write must NOT overwrite the permanent opt-out.
    const t1 = t0 + 2 * DAY;
    const afterExpiry = cache.purgeWithSuppression(dedupeHash, "expired", t1, false, { city: "nyc" });
    expect(afterExpiry?.permanent).toBe(true);
    expect(afterExpiry?.reason).toBe("stopped");
    expect(afterExpiry?.phoneHash).toBe(phoneHash);
    expect(afterExpiry?.suppressUntilMs).toBeUndefined();

    // Even a year later, sweepExpired must not lift the permanent suppression.
    const farFuture = t1 + 365 * DAY;
    cache.sweepExpired(farFuture);
    expect(cache.isSuppressed(dedupeHash, undefined, farFuture)).toBe(true);
    expect(cache.isSuppressed("other-dedupe-hash", phoneHash, farFuture)).toBe(true);
  });

  test("preserves permanent phone tombstones across cross-platform temporary expiry writes and fromSnapshot duplicates", async () => {
    const hingeHash = await computeProspectHmacHash(HMAC_SECRET, "hinge:cross-1");
    const tinderHash = await computeProspectHmacHash(HMAC_SECRET, "tinder:cross-1");
    const phoneHash = await computeProspectHmacHash(HMAC_SECRET, "+12125550188");
    const t0 = Date.UTC(2026, 11, 1, 12, 0, 0);
    const t1 = t0 + DAY;
    const farFuture = t0 + 365 * DAY;

    const snapshot: ExternalProspectCacheSnapshot = {
      prospects: [],
      personaLocks: {},
      tombstones: [
        {
          dedupeHash: hingeHash,
          phoneHash,
          city: "nyc",
          reason: "stopped",
          suppressedAtMs: t0,
          permanent: true,
        },
        // Duplicate/later temporary tombstone for the same dedupeHash
        {
          dedupeHash: hingeHash,
          phoneHash,
          city: "nyc",
          reason: "expired",
          suppressedAtMs: t1,
          suppressUntilMs: t1 + 90 * DAY,
          permanent: false,
        },
        // Cross-platform temporary tombstone sharing the same phoneHash
        {
          dedupeHash: tinderHash,
          phoneHash,
          city: "nyc",
          reason: "expired",
          suppressedAtMs: t1,
          suppressUntilMs: t1 + 90 * DAY,
          permanent: false,
        },
      ],
    };

    const restored = ExternalProspectCache.fromSnapshot(snapshot, HMAC_SECRET, { nowMs: t1 + 1000 });
    restored.sweepExpired(farFuture);
    expect(restored.isSuppressed(hingeHash, undefined, farFuture)).toBe(true);
    expect(restored.isSuppressed(tinderHash, phoneHash, farFuture)).toBe(true);
    expect(restored.isSuppressed("brand-new-hash", phoneHash, farFuture)).toBe(true);

    // Promoting temporary -> permanent also works cleanly.
    const cache2 = new ExternalProspectCache(HMAC_SECRET);
    const tempHash = await computeProspectHmacHash(HMAC_SECRET, "bumble:promote-1");
    const temp = cache2.purgeWithSuppression(tempHash, "expired", t0, false, { phoneHash, city: "nyc" });
    expect(temp?.permanent).toBe(false);
    const promoted = cache2.purgeWithSuppression(tempHash, "stopped", t1, true, { city: "nyc" });
    expect(promoted?.permanent).toBe(true);
    expect(promoted?.reason).toBe("stopped");
    expect(promoted?.phoneHash).toBe(phoneHash);
    expect(promoted?.suppressUntilMs).toBeUndefined();
  });
});

describe("External matchmaker copy has no broken 'not love here' rename artifacts", () => {
  test("default personas and outreach scripts use natural dating/friends copy", () => {
    for (const persona of DEFAULT_MATCHMAKER_REGISTRY.listAllMatchmakers()) {
      expect(persona.bioDisclosure).toContain("not dating here myself");
      expect(persona.bioDisclosure).not.toMatch(/not love (?:on )?here/i);
    }

    const openers = [
      buildLoveOpenerScript({ prospectFirstName: "Alex", cityName: "NYC", promptDetail: "bouldering", tone: "standard" }),
      buildLoveOpenerScript({ prospectFirstName: "Alex", cityName: "NYC", promptDetail: "bouldering", tone: "casual" }),
      buildLoveOpenerScript({ prospectFirstName: "Alex", cityName: "NYC", promptDetail: "bouldering", isReplyFollowup: true, tone: "standard" }),
      buildLoveOpenerScript({ prospectFirstName: "Alex", cityName: "NYC", isReplyFollowup: true, tone: "standard" }),
    ];
    for (const text of openers) {
      expect(text).toMatch(/not dating (?:on )?here myself/i);
      expect(text).not.toMatch(/not love (?:on )?here/i);
    }

    const friendshipOpeners = [
      buildFriendshipMeetupOpenerScript({
        prospectFirstName: "Sam",
        hobbyOrNeighborhood: "climbing",
        activity: "coffee",
        neighborhood: "Williamsburg",
        dayLabel: "Saturday",
        timeLabel: "11am",
        tone: "standard",
      }),
      buildFriendshipMeetupOpenerScript({
        prospectFirstName: "Sam",
        hobbyOrNeighborhood: "climbing",
        activity: "coffee",
        neighborhood: "Williamsburg",
        dayLabel: "Saturday",
        timeLabel: "11am",
        tone: "casual",
      }),
    ];
    for (const text of friendshipOpeners) {
      expect(text).toContain("make new friends");
      expect(text).not.toContain("make new friendship");
    }
  });
});
