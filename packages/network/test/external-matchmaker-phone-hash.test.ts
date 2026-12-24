import { describe, expect, test } from "vitest";
import {
  computeProspectHmacHash,
  ExternalProspectCache,
  normalizeProspectPhone,
  computeProspectPhoneHash,
} from "@thenetwork/core";
import { Accounts } from "../../platform/src/accounts.ts";
import { APPS } from "../../platform/src/apps.ts";
import { MemoryPeopleStore } from "../../platform/src/store.ts";
import {
  ExternalMatchmakerRunner,
  type ExternalPlatformAdapter,
  type ScoutedExternalCandidate,
} from "../service/external-matchmaker-runner.ts";
import type { PgMeetupStore } from "../service/meetup-store.ts";

const HASH_KEY = "unit-test-shared-platform-hash-key-32b!";
const NOW = Date.parse("2026-12-14T16:00:00Z");
const fixedClock = (at = NOW) => ({ now: () => at });

function makeCandidate(overrides: Partial<ScoutedExternalCandidate> = {}): ScoutedExternalCandidate {
  return {
    platformCandidateId: "cand_1",
    channel: "hinge",
    externalHandle: "prospect_handle_1",
    city: "nyc",
    firstName: "Jordan",
    statedAge: 29,
    gender: "woman",
    neighborhood: "Williamsburg",
    bioText: "Love coffee, running, and gallery walks in Brooklyn.",
    interests: ["coffee", "running"],
    mutualLike: true,
    ...overrides,
  };
}

describe("ExternalMatchmakerRunner canonical phone_hash, suppression fail-closed, and catfish tombstoning", () => {
  test("computePhoneHash and ExternalProspectCache use canonical normalized phone: namespace matching Accounts.phoneHash", async () => {
    const accounts = new Accounts(new MemoryPeopleStore(), {
      hashKey: HASH_KEY,
      now: () => NOW,
      apps: (id) => APPS[id],
    });
    const runner = new ExternalMatchmakerRunner({
      clock: fixedClock(),
      hmacSecret: HASH_KEY,
      env: { PLATFORM_HASH_KEY: HASH_KEY, NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1" },
    });
    const cache = new ExternalProspectCache(HASH_KEY);
    const persona = runner.registry.listAllMatchmakers()[0]!;

    const canonicalE164 = "+12125550199";
    const expected = accounts.phoneHash(canonicalE164);

    expect(normalizeProspectPhone("(212) 555-0199")).toBe(canonicalE164);
    expect(normalizeProspectPhone("+1 212-555-0199")).toBe(canonicalE164);
    expect(await runner.computePhoneHash(canonicalE164)).toBe(expected);
    expect(await runner.computePhoneHash("(212) 555-0199")).toBe(expected);

    const up = await cache.upsertProspect({
      id: "ep_canonical_1",
      city: "nyc",
      sourcePlatform: "hinge",
      assignedPersona: persona,
      platformHandleKey: "hinge:alice_canonical",
      phoneE164: "(212) 555-0199",
      firstName: "Alice",
      statedAge: 28,
      gender: "woman",
      seeks: ["man"],
      neighborhood: "SoHo",
      rawFacets: { interest: "coffee" },
      consentState: "intro_single_only",
      nowMs: NOW,
    });
    expect(up.ok).toBe(true);
    if (up.ok) {
      expect(up.record.phoneHash).toBe(expected);
    }
  });

  test("ExternalProspectCache and ExternalMatchmakerRunner keep legacy unprefixed tombstone lookups", async () => {
    const e164 = "+12125550174";
    const legacyHash = await computeProspectHmacHash(HASH_KEY, e164);
    const cache = ExternalProspectCache.fromSnapshot(
      {
        prospects: [],
        personaLocks: {},
        tombstones: [
          {
            dedupeHash: "legacy_dedupe_1",
            phoneHash: legacyHash,
            city: "nyc",
            reason: "stopped",
            suppressedAtMs: NOW - 1000,
            permanent: true,
          },
        ],
      },
      HASH_KEY,
      { nowMs: NOW },
    );

    const runner = new ExternalMatchmakerRunner({
      clock: fixedClock(),
      hmacSecret: HASH_KEY,
      prospectCache: cache,
      env: { PLATFORM_HASH_KEY: HASH_KEY, NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1" },
    });
    const persona = runner.registry.listAllMatchmakers()[0]!;

    // Snapshot with legacy unprefixed phoneHash still blocks re-upsert under a new handle.
    const up = await cache.upsertProspect({
      id: "ep_new_handle",
      city: "nyc",
      sourcePlatform: "hinge",
      assignedPersona: persona,
      platformHandleKey: "hinge:brand_new_handle",
      phoneE164: "(212) 555-0174",
      firstName: "Alex",
      statedAge: 28,
      gender: "woman",
      seeks: ["man"],
      neighborhood: "SoHo",
      rawFacets: { interest: "coffee" },
      consentState: "intro_single_only",
      nowMs: NOW,
    });
    expect(up.ok).toBe(false);
    if (!up.ok) expect(up.reason).toBe("suppressed");

    expect(
      await runner.isSuppressed({
        channel: "hinge",
        externalHandle: "brand_new_handle",
        phoneE164: "(212) 555-0174",
      }),
    ).toBe(true);
  });

  test("runTick checks phoneHash suppression after qualification and fails closed when upsertExternalProspect returns !ok", async () => {
    const e164 = "+12125550199";
    const canonicalHash = await computeProspectHmacHash(HASH_KEY, `phone:${e164}`);
    const legacyHash = await computeProspectHmacHash(HASH_KEY, e164);

    let followupsSent = 0;
    let memberReviewCalls = 0;
    const candidate = makeCandidate();
    const adapter: ExternalPlatformAdapter = {
      channel: "hinge",
      supportedApps: ["love"],
      async scout() { return [candidate]; },
      async sendOutreach() { return { ok: true, channel: "hinge", externalThreadId: "thr_1" }; },
      async sendFollowup() { followupsSent++; return { ok: true, channel: "hinge", externalThreadId: "thr_1" }; },
    };

    // Case 1: Postgres only has a legacy unprefixed suppression row; reply supplies formatted phone.
    const legacyMeetup = {
      sql: Object.assign(async () => [], {}),
      async isPhoneHashSuppressed(h: string) { return h === legacyHash; },
      async suppressExternalProspect() {},
      async upsertSourcingTicket() {},
      async upsertExternalProspect() { return { ok: true as const, id: "ep_1" }; },
    } as unknown as PgMeetupStore;

    const runnerLegacy = new ExternalMatchmakerRunner({
      clock: fixedClock(),
      hmacSecret: HASH_KEY,
      meetup: legacyMeetup,
      adapters: [adapter],
      env: { PLATFORM_HASH_KEY: HASH_KEY, NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1" },
    });
    const resLegacy = await runnerLegacy.runTick({
      force: true,
      requests: [{
        appId: "love",
        city: "nyc",
        memberId: "mem_1",
        memberAge: 30,
        memberGender: "man",
        memberSeeks: ["woman"],
        interests: ["coffee"],
      }],
      onQualifyProspect: async () => ({
        replyText: "Yes I am 29 and would love coffee!",
        confirmedAge: 29,
        phoneE164: "(212) 555-0199",
      }),
      onMemberReview: async () => {
        memberReviewCalls++;
        return {
          approved: true,
          meetupCompleted: true,
          memberQualityPositive: true,
          memberVouchedForOthers: true,
          safetyOrRedFlag: false,
          catfishOrAgeMismatch: false,
        };
      },
    });
    expect(resLegacy.qualifiedCount).toBe(0);
    expect(resLegacy.warmInvitesSent).toBe(0);
    expect(memberReviewCalls).toBe(0);
    expect(followupsSent).toBe(0);
    expect(resLegacy.blocked.some(b => b.reason === "suppressed_tombstone")).toBe(true);

    // Case 2: isPhoneHashSuppressed passes initially (race), then upsertExternalProspect returns { ok: false, reason: "suppressed" }.
    let writtenPhoneHash: string | null = null;
    const racingMeetup = {
      sql: Object.assign(async () => [], {}),
      async isPhoneHashSuppressed() { return false; },
      async suppressExternalProspect() {},
      async upsertSourcingTicket() {},
      async upsertExternalProspect(_app: string, prospect: { phoneHash?: string | null }) {
        writtenPhoneHash = prospect.phoneHash ?? null;
        return { ok: false as const, reason: "suppressed" as const };
      },
    } as unknown as PgMeetupStore;

    const runnerRace = new ExternalMatchmakerRunner({
      clock: fixedClock(),
      hmacSecret: HASH_KEY,
      meetup: racingMeetup,
      adapters: [adapter],
      env: { PLATFORM_HASH_KEY: HASH_KEY, NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1" },
    });
    const resRace = await runnerRace.runTick({
      force: true,
      requests: [{
        appId: "love",
        city: "nyc",
        memberId: "mem_2",
        memberAge: 30,
        memberGender: "man",
        memberSeeks: ["woman"],
        interests: ["coffee"],
      }],
      onQualifyProspect: async () => ({
        replyText: "Yes I am 29 and would love coffee!",
        confirmedAge: 29,
        phoneE164: e164,
      }),
      onMemberReview: async () => {
        memberReviewCalls++;
        return {
          approved: true,
          meetupCompleted: true,
          memberQualityPositive: true,
          memberVouchedForOthers: true,
          safetyOrRedFlag: false,
          catfishOrAgeMismatch: false,
        };
      },
    });
    expect(writtenPhoneHash).toBe(canonicalHash);
    expect(resRace.qualifiedCount).toBe(0);
    expect(resRace.memberProbedCount).toBe(0);
    expect(resRace.warmInvitesSent).toBe(0);
    expect(memberReviewCalls).toBe(0);
    expect(followupsSent).toBe(0);
    expect(resRace.blocked.some(b => b.reason === "suppressed_tombstone" && b.detail === "suppressed")).toBe(true);
    // Cache is also purged and suppressed so the prospect cannot linger in memory.
    const dedupeHash = await runnerRace.computeDedupeHash("hinge", candidate.externalHandle);
    expect(runnerRace.prospectCache.getForApp("love", dedupeHash)).toBeUndefined();
    expect(runnerRace.prospectCache.isSuppressed(dedupeHash, canonicalHash, NOW)).toBe(true);
  });

  test("catfishOrAgeMismatch writes a permanent suppression tombstone and purges the prospect", async () => {
    const e164 = "+12125550188";
    const suppressedCalls: { dedupeHash: string; phoneHash: string | null; reason: string }[] = [];
    const candidate = makeCandidate({ externalHandle: "catfish_handle" });
    const adapter: ExternalPlatformAdapter = {
      channel: "hinge",
      supportedApps: ["love"],
      async scout() { return [candidate]; },
      async sendOutreach() { return { ok: true, channel: "hinge", externalThreadId: "thr_catfish" }; },
      async sendFollowup() { return { ok: true, channel: "hinge", externalThreadId: "thr_catfish" }; },
    };
    const meetup = {
      sql: Object.assign(async () => [], {}),
      async isPhoneHashSuppressed() { return false; },
      async suppressExternalProspect(dedupeHash: string, phoneHash: string | null, _city: string, reason: string) {
        suppressedCalls.push({ dedupeHash, phoneHash, reason });
      },
      async upsertSourcingTicket() {},
      async upsertExternalProspect() { return { ok: true as const, id: "ep_catfish" }; },
    } as unknown as PgMeetupStore;

    const runner = new ExternalMatchmakerRunner({
      clock: fixedClock(),
      hmacSecret: HASH_KEY,
      meetup,
      adapters: [adapter],
      env: { PLATFORM_HASH_KEY: HASH_KEY, NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1" },
    });
    const res = await runner.runTick({
      force: true,
      requests: [{
        appId: "love",
        city: "nyc",
        memberId: "mem_3",
        memberAge: 30,
        memberGender: "man",
        memberSeeks: ["woman"],
        interests: ["coffee"],
      }],
      onQualifyProspect: async () => ({
        replyText: "Yes I am 29 and open to coffee!",
        confirmedAge: 29,
        phoneE164: e164,
      }),
      onMemberReview: async () => ({
        approved: true,
        meetupCompleted: true,
        memberQualityPositive: false,
        memberVouchedForOthers: false,
        safetyOrRedFlag: false,
        catfishOrAgeMismatch: true,
      }),
    });

    const dedupeHash = await runner.computeDedupeHash("hinge", candidate.externalHandle);
    const expectedPhoneHash = await runner.computePhoneHash(e164);
    expect(res.warmInvitesSent).toBe(0);
    expect(res.tombstonesCreated).toBe(1);
    expect(runner.prospectCache.getForApp("love", dedupeHash)).toBeUndefined();
    expect(await runner.isSuppressed({ channel: "hinge", externalHandle: candidate.externalHandle, phoneE164: e164 })).toBe(true);
    expect(suppressedCalls).toEqual([
      { dedupeHash, phoneHash: expectedPhoneHash, reason: "red_flag" },
    ]);
  });

  test("international spellings normalize to one canonical form", async () => {
    for (const spelling of ["+44 (20) 7946 0958", "+44-20-7946-0958", "0044 20 7946 0958", "00442079460958"]) {
      expect(normalizeProspectPhone(spelling)).toBe("+442079460958");
      expect(await computeProspectPhoneHash(HASH_KEY, spelling))
        .toBe(await computeProspectPhoneHash(HASH_KEY, "+442079460958"));
    }
  });
});
